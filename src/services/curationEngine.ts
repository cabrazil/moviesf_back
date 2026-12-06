import { prismaApp as prisma } from '../prisma';
import { jevService, SubSentimentCandidate } from './jevService';
import { OscarDataService } from './OscarDataService';
import { createAIProvider, getDefaultConfig, AIProvider } from '../utils/aiProvider';
import { updateRelevanceRankingForMovie } from '../utils/relevanceRanking';
import { inferEntryType } from '../utils/emotionalEntryType';
import { processSingleMovie, hasNonLatinCharacters, resolveLocalizedMovieTitle } from '../scripts/populateMovies';
import { generateUniqueSlug } from '../utils/slugGenerator';

/**
 * Limita uma Promise a um tempo máximo (ms). Se exceder, rejeita com timeout.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label = 'operação'): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout de ${ms}ms atingido em: ${label}`)), ms)
    )
  ]);
}

export interface JofEvaluationResult {
  jofId: number;
  jofText: string;
  mainSentimentName: string;
  intentionType: string;
  intentionDescription: string;
  score: number;
  tier: 'Ouro' | 'Prata' | 'Bronze' | 'Sem Bônus';
  matchesCount: number;
  totalExpected: number;
  coverageRatio: number;
  averageRelevance: number;
  jofAffinity?: number;
  activeAlignments: Array<{ id: number; name: string; relevance: number }>;
}

export interface CurationPreviewOutput {
  movie: {
    id: string;
    title: string;
    year: number | null;
    tmdbId: number;
    slug?: string;
    description?: string | null;
    keywords?: string[];
  };
  topSelections: JofEvaluationResult[];
  allResults: JofEvaluationResult[];
}

export interface CurationSavedOutput {
  movie: {
    id: string;
    title: string;
    year: number | null;
    tmdbId: number;
    slug?: string;
    url: string;
  };
  savedSuggestions: Array<{
    label: string;
    jofId: number;
    score: number;
    tier: string;
    sentiment: string;
    intention: string;
    journeyText: string;
    reflection: string;
  }>;
}

/**
 * Fórmula oficial de RelevanceScore do Vibesfilm (com ponderação por expectedWeight, afinidade direta JOF e suavização de superlotação)
 */
export function computeScore(
  activeAlignments: Array<{ relevance: number; expectedWeight?: number }>,
  allCandidates: Array<{ expectedWeight?: number }>,
  jofAffinity?: number,
  currentJofMovieCount?: number,
  isForcedJof: boolean = false
): {
  score: number;
  tier: 'Ouro' | 'Prata' | 'Bronze' | 'Sem Bônus';
  coverageRatio: number;
  averageRelevance: number;
} {
  const totalExpected = allCandidates.length;
  if (activeAlignments.length === 0 || totalExpected === 0) {
    return { score: 0, tier: 'Sem Bônus', coverageRatio: 0, averageRelevance: 0 };
  }

  // 1. Média ponderada pelo quadrado do expectedWeight (privilegia subSentiments nucleares da JOF, weight >= 0.90)
  let weightedSum = 0;
  let weightTotalActive = 0;
  let hasCoreSubActivated = false;

  for (const a of activeAlignments) {
    const w = a.expectedWeight ?? 0.8;
    const wSq = w * w;
    weightedSum += a.relevance * wSq;
    weightTotalActive += wSq;
    if (w >= 0.95 && a.relevance >= 0.65) {
      hasCoreSubActivated = true;
    }
  }

  const weightedAvg = weightTotalActive > 0
    ? weightedSum / weightTotalActive
    : activeAlignments.reduce((acc, r) => acc + r.relevance, 0) / activeAlignments.length;

  // Se jofAffinity (coerência direta do filme com a prateleira) estiver presente, combina 75% subSentiments + 25% afinidade direta
  const effectiveAvg = typeof jofAffinity === 'number'
    ? weightedAvg * 0.75 + jofAffinity * 0.25
    : weightedAvg;

  const intensity = Math.pow(effectiveAvg, 1.5) * 10;

  // 2. Cobertura inteligente sobre o núcleo (máx 9 quando jofAffinity >= 0.72)
  const highShelfAffinity = typeof jofAffinity === 'number' && jofAffinity >= 0.72;
  const effectiveDenominator = highShelfAffinity ? Math.min(totalExpected, 9) : totalExpected;
  const coverageRatio = Math.min(1.0, activeAlignments.length / effectiveDenominator);

  // 3. Bônus de Cobertura (exige que pelo menos 1 subSentiment nuclear >= 0.95 esteja ativo e afinidade mínima com a prateleira)
  const affinityOkForGold = typeof jofAffinity === 'number' ? jofAffinity >= 0.68 : true;
  let bonus = 0;
  let tier: 'Ouro' | 'Prata' | 'Bronze' | 'Sem Bônus' = 'Sem Bônus';
  if (coverageRatio >= 0.75 && hasCoreSubActivated && affinityOkForGold) {
    bonus = 0.6;
    tier = 'Ouro';
  } else if (coverageRatio >= 0.65 && hasCoreSubActivated) {
    bonus = 0.4;
    tier = 'Prata';
  } else if (coverageRatio >= 0.50) {
    bonus = 0.2;
    tier = 'Bronze';
  }

  let rawScore = intensity * Math.sqrt(coverageRatio) + bonus;

  // 4. Penalidade de incoerência de prateleira (ex: filmes de ação/terror/comédia caindo em prateleiras incompatíveis)
  if (typeof jofAffinity === 'number' && jofAffinity < 0.58) {
    const penaltyFactor = Math.max(0.35, jofAffinity / 0.68);
    rawScore *= penaltyFactor;
  }

  // 5. Balanceamento de catálogo (evita concentração excessiva nas mesmas JOFs superlotadas)
  if (!isForcedJof && typeof currentJofMovieCount === 'number') {
    if (currentJofMovieCount > 35) {
      const saturationPenalty = Math.min(0.45, (currentJofMovieCount - 35) * 0.012);
      rawScore -= saturationPenalty;
    } else if (currentJofMovieCount < 18) {
      const scarcityBoost = Math.min(0.20, (18 - currentJofMovieCount) * 0.02);
      rawScore += scarcityBoost;
    }
  }

  const score = Math.max(0, Math.min(Number(rawScore.toFixed(3)), 10.0));

  return {
    score,
    tier,
    coverageRatio,
    averageRelevance: Number(effectiveAvg.toFixed(3))
  };
}

/**
 * Enriquece o filme com keywords emocionais e semânticas fiéis ao gênero e tom real da obra
 */
export async function enrichMovieKeywords(
  movieId: string,
  tmdbId: number,
  title: string,
  year: number | null,
  genres: string[] | null,
  description: string | null,
  currentKeywords: string[],
  provider: AIProvider = 'deepseek'
): Promise<{ success: boolean; addedCount: number }> {
  try {
    const config = getDefaultConfig(provider);
    const ai = createAIProvider(config);

    const systemPrompt = "Você é um especialista em análise cinematográfica e metadados semânticos.";
    const prompt = `Filme: '${title}' (${year || 'N/A'}).
Gêneros oficiais: ${genres?.join(', ') || 'N/A'}
Keywords atuais: ${currentKeywords.slice(0, 30).join(', ')}
Sinopse: ${description || 'Sinopse não disponível.'}

Sua tarefa é gerar uma lista de 10 a 15 keywords enriquecidas em português para este filme, sendo 100% FIEL ao tom predominante e aos gêneros da obra:
- Se for Comédia, Sátira, Animação, Aventura, Romance ou Família: respeite o subgênero exato da obra (ex: humor ácido, sátira social, ironia afiada e situações absurdas para comédias satíricas/irreverentes; ou humor contagiante, aventura encantadora, leveza familiar e romance solar para obras leves/familiares).
- Se for Ação, Ficção Científica, Crime, Thriller ou Terror: foque no ritmo, tensão, medo, sobrenatural, espetáculo ou intriga (ex: tensão sobrenatural, pavor crescente, adrenalina pura, ritmo eletrizante, reviravolta inteligente, ação visceral).
- APENAS use termos de melancolia, luto, solidão, tristeza íntima ou esgotamento se o filme for genuinamente um Drama focado nesses temas. NUNCA dramatize artificialmente filmes de ação, aventura, comédia, animação ou terror/horror.

As novas keywords devem:
- Ser em português (minúsculas)
- Ser termos ou expressões curtas (máximo 3-4 palavras)
- NÃO REPETIR as keywords atuais

Formatação estrita: retorne APENAS os termos separados por VÍRGULA, sem numeração, sem aspas, sem introdução.
Exemplo: humor contagiante, ritmo eletrizante, encanto visual, calor familiar, mistério engenhoso`;

    const response = await withTimeout(
      ai.generateResponseWithFallback(systemPrompt, prompt, {
        maxTokens: 250,
        temperature: 0.6
      }),
      25000, 'enriquecimento de keywords'
    );

    if (!response.success || !response.content) {
      return { success: false, addedCount: 0 };
    }

    const aiText = response.content.replace(/```[\s\S]*?```/g, '').trim();
    const rawNewKeywords = aiText
      .split(',')
      .map(k => k.trim().toLowerCase())
      .filter(k => k.length > 2);

    const existingLower = new Set(currentKeywords.map(k => k.toLowerCase()));
    const newKeywords = Array.from(new Set(rawNewKeywords.filter(k => !existingLower.has(k))));

    if (newKeywords.length === 0) {
      return { success: true, addedCount: 0 };
    }

    const keywordsStringLiteral = newKeywords.map(k => `'${k.replace(/'/g, "''")}'`).join(',');
    const updateQuery = `
      UPDATE "Movie" 
      SET keywords = (
        SELECT ARRAY_AGG(DISTINCT x) 
        FROM UNNEST(keywords || ARRAY[${keywordsStringLiteral}]::text[]) AS x
      )
      WHERE id = '${movieId}';
    `;

    await prisma.$executeRawUnsafe(updateQuery);
    return { success: true, addedCount: newKeywords.length };
  } catch (error) {
    return { success: false, addedCount: 0 };
  }
}

/**
 * Salva a curadoria de uma jornada sugerida
 */
export async function saveSuggestionFlow(
  movieId: string,
  targetJof: JofEvaluationResult,
  movie: { title: string; year: number | null; keywords: string[]; description: string | null },
  dnaSubSentiments: Array<{ id: number; name: string; mainSentimentId?: number }>,
  positionLabel: string = '1ª Opção',
  provider: AIProvider = 'deepseek',
  verbose: boolean = false
): Promise<{ reflection: string }> {
  let reflection = '';
  const explanationsMap = new Map<string, string>();

  if (verbose) {
    console.log(`\n   ✍️ Gerando reflexão e explicações de cenas (${positionLabel}) com ${provider.toUpperCase()}...`);
  }

  try {
    const ai = createAIProvider(getDefaultConfig(provider));
    const approvedList = targetJof.activeAlignments
      .map(a => `- ${a.name} (Alinhamento Jev: ${(a.relevance * 100).toFixed(0)}%)`)
      .join('\n');

    const prompt = `Você é o curador especialista em cinema do "vibesfilm".
A engine analítica validou que o filme "${movie.title}" (${movie.year || 'N/A'}) possui com alta certeza os seguintes sentimentos comprovados:
${approvedList}

Dados do Filme:
- Sinopse: ${movie.description || 'N/A'}
- Keywords: ${movie.keywords.slice(0, 15).join(', ')}
- Contexto emocional: ${targetJof.mainSentimentName}
- Intenção emocional: ${targetJof.intentionType}${targetJof.intentionDescription ? ` ("${targetJof.intentionDescription}")` : ''}
- Jornada alvo: "${targetJof.jofText}"

Tarefas:
1. Para cada sentimento confirmado acima, escreva UMA ÚNICA frase curta (estilo microconto, máx. 160 caracteres) descrevendo a CENA ou DINÂMICA específica do filme que encarna esse sentimento. Proibido clichês como "O filme mostra...".
2. Escreva uma reflexão poética recomendatória (entre 14 e 24 palavras) em Frase Nominal (sem verbo inicial) que resume a essência dessa jornada.

Retorne em formato JSON STRICT:
{
  "explanations": {
    "Nome Exato do Sentimento": "Frase descritiva da cena..."
  },
  "reflection": "frase poética nominal curta..."
}`;

    const resp = await withTimeout(
      ai.generateResponseWithFallback("Você é um curador de cinema.", prompt, { temperature: 0.7 }),
      30000, 'geração de reflexão'
    );
    let jsonString = resp.content.trim();
    const jsonMatch = jsonString.match(/\{[\s\S]*\}/);
    if (jsonMatch) jsonString = jsonMatch[0];

    const parsed = JSON.parse(jsonString);
    reflection = parsed.reflection || '';
    if (parsed.explanations) {
      for (const [k, v] of Object.entries(parsed.explanations)) {
        explanationsMap.set(k, String(v));
      }
    }
  } catch {
    reflection = `a essência de ${targetJof.activeAlignments.slice(0, 3).map(a => a.name.toLowerCase()).join(', ')} na jornada do espectador`;
  }

  // Refinamento de frase nominal se necessário
  if (reflection && /^[A-ZÁÀÂÃÉÈÊÍÏÓÔÕÖÚÇ][a-zà-ÿ]+(ndo|ram|riam|rá|rão|va|ram|sou|sse)\b/.test(reflection)) {
    try {
      const ai = createAIProvider(getDefaultConfig(provider));
      const repPrompt = `Transforme em Frase Nominal poética e direta (sem verbo inicial, máx. 24 palavras):\n"${reflection}"\nResponda APENAS com a nova frase.`;
      const repResp = await withTimeout(
        ai.generateResponseWithFallback('Você é um editor de texto.', repPrompt, { temperature: 0.7 }),
        20000, 'refinamento de frase nominal'
      );
      reflection = repResp.content.trim().replace(/^["']|["']$/g, '');
    } catch {
      // mantém
    }
  }

  // Gravar MovieSentiment
  if (verbose) {
    console.log(`   💾 Gravando ${targetJof.activeAlignments.length} SubSentimentos e vínculo JOF ${targetJof.jofId}...`);
  }
  const subMap = new Map(dnaSubSentiments.map(s => [s.name, s]));
  for (const match of targetJof.activeAlignments) {
    const sub = subMap.get(match.name) || dnaSubSentiments.find(s => s.id === match.id);
    if (!sub) continue;

    const explanation = explanationsMap.get(match.name) ||
      `Alinhamento verificado via Jev Engine (${(match.relevance * 100).toFixed(0)}%).`;

    await prisma.movieSentiment.upsert({
      where: {
        movieId_mainSentimentId_subSentimentId: {
          movieId,
          mainSentimentId: sub.mainSentimentId || 18,
          subSentimentId: sub.id
        }
      },
      update: {
        relevance: match.relevance,
        explanation,
        updatedAt: new Date()
      },
      create: {
        movieId,
        mainSentimentId: sub.mainSentimentId || 18,
        subSentimentId: sub.id,
        relevance: match.relevance,
        explanation
      }
    });
  }

  // Gravar MovieSuggestionFlow
  const existingSuggestion = await prisma.movieSuggestionFlow.findFirst({
    where: { movieId, journeyOptionFlowId: targetJof.jofId }
  });

  if (existingSuggestion) {
    await prisma.movieSuggestionFlow.update({
      where: { id: existingSuggestion.id },
      data: {
        relevanceScore: targetJof.score,
        reason: reflection || existingSuggestion.reason
      }
    });
  } else {
    await prisma.movieSuggestionFlow.create({
      data: {
        movieId,
        journeyOptionFlowId: targetJof.jofId,
        relevanceScore: targetJof.score,
        reason: reflection || "Reflexão curatorial sobre o filme.",
        relevance: 1
      }
    });
  }

  return { reflection };
}

/**
 * Gera ganchos de Landing Page
 */
export async function generateLandingPageHook(
  tmdbId: number,
  title: string,
  year: number | null,
  genres: string[] | null,
  keywords: string[] | null,
  description: string | null,
  sentimentName: string,
  provider: AIProvider = 'deepseek',
  verbose: boolean = false
): Promise<{ success: boolean; hook?: string; targetAudience?: string }> {
  try {
    if (verbose) {
      console.log(`   🌐 Gerando Landing Page Hook e Target Audience...`);
    }
    const config = getDefaultConfig(provider);
    const ai = createAIProvider(config);

    const emotionalPrompt = `Filme: '${title}' (${year || 'N/A'}). Gêneros: ${genres?.join(', ') || 'N/A'}. Keywords: ${keywords?.slice(0, 10).join(', ') || 'N/A'}. Lente emocional: ${sentimentName}.
Sinopse: ${description || 'N/A'}

Qual é o principal benefício emocional ou experiência interna que este filme oferece a quem o assiste?
Responda em UMA ÚNICA FRASE curta (máximo 12 palavras), começando com verbo no infinitivo ou substantivo.
Responda APENAS com essa frase, sem aspas.`;

    const emotionalResp = await withTimeout(
      ai.generateResponseWithFallback("Você é um curador de cinema.", emotionalPrompt, { maxTokens: 100, temperature: 0.5 }),
      15000, 'benefício emocional'
    );
    const emotionalBenefit = emotionalResp.content?.trim().replace(/^["']|["']$/g, '') || `uma jornada marcante de ${sentimentName.toLowerCase()}`;
    const targetAudience = `Este filme pode ser perfeito para quem busca ${emotionalBenefit}.`;

    const MAX_HOOK_CHARS = 140;
    const hookPrompt = `Filme: '${title}' (${year || 'N/A'}). Gêneros: ${genres?.join(', ') || 'N/A'}. Keywords: ${keywords?.slice(0, 10).join(', ') || 'N/A'}.
Crie um gancho emocional imersivo e conciso (entre 110 e 135 caracteres, MÁXIMO ABSOLUTO de ${MAX_HOOK_CHARS} caracteres; cerca de 16 a 22 palavras) para a página do filme.
Capture a atmosfera, o impacto e a vibe do filme em uma única frase marcante, sem clichês de marketing (NUNCA use "Prepare-se", "Imperdível", "Assista", "Uma jornada inesquecível", nem cite nomes de personagens).
Responda APENAS com a frase direta, sem aspas.`;

    const hookResp = await withTimeout(
      ai.generateResponseWithFallback("Você é um redator cinematográfico de elite (máximo de 140 caracteres).", hookPrompt, { maxTokens: 150, temperature: 0.7 }),
      20000, 'landing page hook'
    );
    let hook = hookResp.content?.trim().replace(/^["']|["']$/g, '') || '';
    hook = hook.replace(/```[\s\S]*?```/g, '').trim();

    if (hook.length > MAX_HOOK_CHARS) {
      try {
        const shortenPrompt = `Reescreva a frase abaixo mantendo a mesma atmosfera poética e sentido completo, mas reduzindo obrigatoriamente para NO MÁXIMO ${MAX_HOOK_CHARS} caracteres (atualmente tem ${hook.length} caracteres):
"${hook}"
Responda APENAS com a frase reescrita, sem aspas.`;
        const shortenResp = await withTimeout(
          ai.generateResponseWithFallback("Você é um editor conciso de cinema.", shortenPrompt, { maxTokens: 120, temperature: 0.5 }),
          15000, 'shorten landing page hook'
        );
        const shortened = shortenResp.content?.trim().replace(/^["']|["']$/g, '').replace(/```[\s\S]*?```/g, '').trim() || '';
        if (shortened.length > 0 && shortened.length <= MAX_HOOK_CHARS + 5) {
          hook = shortened;
        }
      } catch {
        // mantém hook original se falhar o segundo passo
      }
    }

    if (targetAudience && hook) {
      await prisma.movie.update({
        where: { tmdbId },
        data: {
          landingPageHook: hook,
          targetAudienceForLP: targetAudience
        }
      });
      if (verbose) {
        console.log(`   ✅ Vitrine gerada!`);
      }
      return { success: true, hook, targetAudience };
    }
    return { success: false };
  } catch (error) {
    return { success: false };
  }
}

/**
 * Pré-seleciona as jornadas (JOFs) mais compatíveis usando o provider de IA (ex: DeepSeek)
 * para reduzir drasticamente o volume de chamadas à Jev Engine sem perda de precisão.
 */
async function preSelectJofCandidates<
  T extends {
    jofId: number;
    jofText: string;
    mainSentimentName: string;
    intentionType: string;
  }
>(
  movie: {
    title: string;
    year: number | null;
    genres: string[] | null;
    keywords: string[] | null;
    description: string | null;
  },
  candidates: T[],
  provider: AIProvider,
  verbose: boolean
): Promise<T[]> {
  try {
    const config = getDefaultConfig(provider);
    const ai = createAIProvider(config);

    const catalogLines = candidates
      .map(c => `${c.jofId}: [${c.mainSentimentName} | ${c.intentionType}] ${c.jofText}`)
      .join('\n');

    const systemPrompt = 'Você é um curador cinematográfico especialista em psicologia emocional e recomendação de filmes.';
    const prompt = `Filme: "${movie.title}" (${movie.year || 'N/A'})
Gêneros: ${(movie.genres || []).join(', ') || 'N/A'}
Keywords: ${(movie.keywords || []).slice(0, 25).join(', ') || 'N/A'}
Sinopse: ${movie.description || 'Não disponível.'}

Abaixo estão ${candidates.length} jornadas emocionais disponíveis (ID: [Humor | Intenção] Descrição):
${catalogLines}

Selecione os 15 a 18 IDs mais compatíveis com o tom real, gênero e carga emocional deste filme (incluindo diferentes humores/intenções quando fizer sentido genuíno).
- NUNCA escolha jornadas leves/alegres para filmes pesados/terror, nem jornadas de tristeza profunda para comédias leves/ação pura.
- Retorne APENAS os números dos IDs selecionados separados por vírgula (ex: 12, 25, 43, 86). Sem texto adicional.`;

    const response = await withTimeout(
      ai.generateResponseWithFallback(systemPrompt, prompt, {
        maxTokens: 120,
        temperature: 0.2
      }),
      25000,
      'pré-seleção de JOFs'
    );

    if (!response.success || !response.content) {
      if (verbose) console.log(`   ⚠️ Pré-seleção falhou; avaliando todas as ${candidates.length} jornadas.`);
      return candidates;
    }

    const validMap = new Map(candidates.map(c => [c.jofId, c]));
    const parsedIds = Array.from(
      new Set(
        (response.content.match(/\d+/g) || [])
          .map(n => parseInt(n, 10))
          .filter(id => validMap.has(id))
      )
    ).slice(0, 20);

    if (parsedIds.length < 5) {
      if (verbose) console.log(`   ⚠️ Pré-seleção retornou poucos IDs (${parsedIds.length}); avaliando todas as ${candidates.length} jornadas.`);
      return candidates;
    }

    if (verbose) {
      console.log(`   ⚡ Pré-seleção (${provider.toUpperCase()}): ${candidates.length} ➔ ${parsedIds.length} jornadas selecionadas (${parsedIds.join(', ')})`);
    }
    return parsedIds.map(id => validMap.get(id)!);
  } catch (err) {
    if (verbose) console.log(`   ⚠️ Erro na pré-seleção; usando todas as ${candidates.length} jornadas.`);
    return candidates;
  }
}

/**
 * Executa a avaliação completa (Preview) de um filme contra as jornadas
 */
export async function evaluateMovie(
  title: string,
  year?: number,
  options?: {
    tmdbId?: number;
    sentiment?: string;
    intention?: string;
    jofId?: number;
    replace?: boolean;
    provider?: AIProvider;
    threshold?: number;
    verbose?: boolean;
    full?: boolean;
  }
): Promise<CurationPreviewOutput> {
  const provider = options?.provider || 'deepseek';
  const threshold = options?.threshold ?? 0.55;
  const forcedJofId = options?.jofId;
  const tmdbId = options?.tmdbId;
  const verbose = Boolean(options?.verbose);
  const targetSentiment = options?.sentiment?.toLowerCase().trim();
  const targetIntention = options?.intention?.toLowerCase().trim();

  if (verbose) {
    console.log(`\n📥 [1/4] Ingestão e Verificação do Filme...`);
  }

  const selectFields = {
    id: true,
    title: true,
    year: true,
    genres: true,
    keywords: true,
    description: true,
    tmdbId: true,
    slug: true,
    certification: true
  };

  let movie = null;
  if (tmdbId) {
    movie = await prisma.movie.findUnique({ where: { tmdbId }, select: selectFields });
  } else if (title) {
    movie = await prisma.movie.findFirst({
      where: {
        title: { equals: title, mode: 'insensitive' },
        ...(year ? { year } : {})
      },
      select: selectFields
    });
  }

  if (!movie) {
    if (verbose) {
      console.log(`   🔍 Filme não encontrado no banco local. Executando ingestão multilíngue TMDB...`);
    }
    const ingest = await processSingleMovie(title, year, false, tmdbId);
    if (!ingest.success || !ingest.movieId) {
      throw new Error(`Falha na ingestão do filme "${title || `TMDB ${tmdbId}`}" no TMDB/OMDb.`);
    }
    movie = await prisma.movie.findUnique({ where: { id: ingest.movieId }, select: selectFields });
  } else if (verbose) {
    console.log(`   ✅ Filme já catalogado na base: "${movie.title}" (${movie.year || 'N/A'}) [TMDB: ${movie.tmdbId}]`);
  }

  if (!movie || !movie.tmdbId) {
    throw new Error('Não foi possível carregar os dados completos do filme.');
  }

  // Auto-healing: verificar se o título possui caracteres não-latinos
  if (hasNonLatinCharacters(movie.title)) {
    if (verbose) {
      console.log(`   🌐 Título possui caracteres não-latinos: "${movie.title}". Resolvendo localização...`);
    }
    const localizedTitle = await resolveLocalizedMovieTitle(movie.tmdbId, movie.title, movie.title);
    if (localizedTitle !== movie.title) {
      const newSlug = await generateUniqueSlug(localizedTitle, movie.year || undefined, movie.tmdbId);
      await prisma.movie.update({
        where: { id: movie.id },
        data: { title: localizedTitle, slug: newSlug }
      });
      if (verbose) {
        console.log(`   ✅ Título e slug atualizados no banco: "${localizedTitle}" (slug: "${newSlug}")`);
      }
      movie.title = localizedTitle;
      movie.slug = newSlug;
    }
  }

  // Enriquecer Oscars
  try {
    const oscarService = new OscarDataService();
    await oscarService.enrichMovieAwards(movie.tmdbId);
  } catch {
    // ignorar
  }

  // Enriquecer keywords
  if (verbose) {
    console.log(`\n🏷️ [2/4] Enriquecimento Semântico de Keywords...`);
    console.log(`   Keywords originais TMDB (${movie.keywords?.length || 0}): ${movie.keywords?.slice(0, 8).join(', ')}...`);
  }
  const enrichRes = await enrichMovieKeywords(
    movie.id,
    movie.tmdbId,
    movie.title,
    movie.year,
    movie.genres || [],
    movie.description,
    movie.keywords || [],
    provider
  );

  if (enrichRes.addedCount > 0) {
    if (verbose) {
      console.log(`   ✨ Adicionadas ${enrichRes.addedCount} keywords emocionais profundas.`);
    }
    const updatedMovie = await prisma.movie.findUnique({ where: { id: movie.id }, select: { keywords: true } });
    if (updatedMovie?.keywords) movie.keywords = updatedMovie.keywords;
  } else if (verbose) {
    console.log(`   ✅ Keywords já otimizadas.`);
  }

  // Carregar SubSentiments e JOFs
  if (verbose) {
    console.log(`\n🧠 [3/4] Avaliação de Sentimentos e Jornadas (Jev Engine)...`);
  }
  const allSubSentiments = await prisma.subSentiment.findMany();
  const subMap = new Map(allSubSentiments.map(s => [s.id, s]));

  // Contagem de filmes atuais por JOF para balanceamento de superlotação
  const jofCountsRaw = await prisma.movieSuggestionFlow.groupBy({
    by: ['journeyOptionFlowId'],
    _count: { id: true }
  });
  const jofMovieCountsMap = new Map<number, number>(
    jofCountsRaw.map(c => [c.journeyOptionFlowId, c._count.id])
  );

  const allJofs = await prisma.journeyOptionFlow.findMany({
    where: forcedJofId ? { id: forcedJofId } : undefined,
    include: {
      journeyStepFlow: {
        include: {
          journeyFlow: {
            include: { mainSentiment: true }
          },
          emotionalIntentionJourneySteps: {
            include: {
              emotionalIntention: {
                include: { mainSentiment: true }
              }
            }
          }
        }
      }
    },
    orderBy: { id: 'asc' }
  });

  const jofRels = await prisma.journeyOptionFlowSubSentiment.findMany({
    orderBy: { weight: 'desc' }
  });

  const jofRelsMap = new Map<number, typeof jofRels>();
  for (const rel of jofRels) {
    if (!jofRelsMap.has(rel.journeyOptionFlowId)) {
      jofRelsMap.set(rel.journeyOptionFlowId, []);
    }
    jofRelsMap.get(rel.journeyOptionFlowId)!.push(rel);
  }

  const evaluationCandidates: Array<{
    jofId: number;
    jofText: string;
    mainSentimentId: number;
    mainSentimentName: string;
    mainSentimentKeywords: string[];
    intentionType: string;
    intentionDescription: string;
    candidates: SubSentimentCandidate[];
  }> = [];

  const horrorInGenres = (movie.genres || []).some(g => /\b(terror|horror)\b/i.test(g));
  const horrorInText = /\b(terror|horror|sobrenatural|supernatural|possess[ãa]o|possession|exorcismo|dem[ôo]nio|demoniac|maldi[çc][ãa]o|assombra[çc][ãa]o|assombrado|seance|haunting|slasher|macabr[oa]s?|gore)\b|esp[íi]rito(s)?\s+(malign|vingativ|demon|obsessor|sombri|do mal)/i.test(
    `${(movie.keywords || []).join(' ')} ${movie.description || ''}`
  );
  const isFamilyOrLightGenre = (movie.genres || []).some(g => /anima(ção|cao)|fam[íi]lia|romance|com[eé]dia/i.test(g.trim()));
  const isHorrorGenre = horrorInGenres || (horrorInText && !isFamilyOrLightGenre);
  const HORROR_ELIGIBLE_JOFS = new Set([10, 60, 87, 98, 99, 100, 101, 105, 180]);

  if (verbose) {
    console.log(`   🎭 Gêneros no banco: [${(movie.genres || []).join(', ')}]`);
    if (isHorrorGenre && !forcedJofId) {
      console.log(`   👻 Filtro de Terror/Sobrenatural ativado -> Restringindo às 9 JOFs de Tensão/Suspense/Terror.`);
    }
  }

  for (const jof of allJofs) {
    if (!jof.isEndState && !forcedJofId) continue;
    if (!forcedJofId && !options?.full && isHorrorGenre && !HORROR_ELIGIBLE_JOFS.has(jof.id)) {
      continue;
    }
    const rels = jofRelsMap.get(jof.id) || [];
    if (rels.length < 4 && !forcedJofId) continue;

    const eij = jof.journeyStepFlow?.emotionalIntentionJourneySteps?.[0]?.emotionalIntention;
    const mainSent = eij?.mainSentiment || jof.journeyStepFlow?.journeyFlow?.mainSentiment || null;

    const mainSentName = mainSent?.name || 'Geral';
    const mainSentKeywords = mainSent?.keywords || [];
    const intentionType = eij?.intentionType || 'GERAL';
    const intentionDescription = eij?.description || '';

    if (targetSentiment) {
      const match =
        mainSentName.toLowerCase().includes(targetSentiment) ||
        mainSentKeywords.some(k => k.toLowerCase().includes(targetSentiment));
      if (!match) continue;
    }

    if (targetIntention && !intentionType.toLowerCase().includes(targetIntention)) {
      continue;
    }

    const seenNames = new Set<string>();
    const candidates: SubSentimentCandidate[] = [];
    for (const rel of rels) {
      const s = subMap.get(rel.subSentimentId);
      const name = s?.name || `Sub ${rel.subSentimentId}`;
      const normName = name.toLowerCase().trim();
      if (seenNames.has(normName)) continue;
      seenNames.add(normName);
      candidates.push({
        id: rel.subSentimentId,
        name,
        keywords: s?.keywords || [],
        expectedWeight: Number(rel.weight)
      });
    }

    evaluationCandidates.push({
      jofId: jof.id,
      jofText: jof.text,
      mainSentimentId: mainSent?.id || 18,
      mainSentimentName: mainSentName,
      mainSentimentKeywords: mainSentKeywords,
      intentionType,
      intentionDescription,
      candidates
    });
  }

  if (evaluationCandidates.length === 0) {
    throw new Error(`Nenhuma jornada elegível encontrada para os filtros fornecidos.`);
  }

  let finalCandidates = evaluationCandidates;
  if (!forcedJofId && !options?.full && evaluationCandidates.length > 18) {
    const preSelected = await preSelectJofCandidates(
      movie!,
      evaluationCandidates,
      provider,
      verbose
    );
    if (preSelected.length >= 5) {
      finalCandidates = preSelected;
    }
  }

  if (verbose) {
    console.log(`   🔍 Analisando ${finalCandidates.length} opções de jornada com Jev Engine...`);
  }

  // Avaliação Jev em lotes
  const results: JofEvaluationResult[] = [];
  const BATCH_SIZE = 10;
  let lastJevError: string | undefined;
  let fatalApiError: string | undefined;

  for (let i = 0; i < finalCandidates.length; i += BATCH_SIZE) {
    if (fatalApiError) break;

    const chunk = finalCandidates.slice(i, i + BATCH_SIZE);
    if (verbose) {
      process.stdout.write(`   ⏳ Processando ${i + 1} a ${Math.min(i + BATCH_SIZE, finalCandidates.length)} de ${finalCandidates.length}...\r`);
    }
    const chunkPromises = chunk.map(async item => {
      try {
        const jevRes = await jevService.evaluateSentimentAlignment(
          {
            title: movie!.title,
            year: movie!.year || undefined,
            genres: movie!.genres,
            keywords: movie!.keywords,
            description: movie!.description || undefined,
            journeyOptionText: item.jofText,
            mainSentimentName: item.mainSentimentName,
            mainSentimentKeywords: item.mainSentimentKeywords,
            intentionType: item.intentionType,
            intentionDescription: item.intentionDescription,
            candidates: item.candidates
          },
          { threshold }
        );

        if (!jevRes.success || !jevRes.alignments) {
          if (jevRes.error) {
            lastJevError = jevRes.error;
            if (/\b(401|402|403)\b|Insufficient credits|OPENROUTER_API_KEY/i.test(jevRes.error)) {
              fatalApiError = jevRes.error;
            }
          }
          return null;
        }

        const active = jevRes.alignments.filter(a => a.isActivated);
        const currentCount = jofMovieCountsMap.get(item.jofId) || 0;
        const { score, tier, coverageRatio, averageRelevance } = computeScore(
          active.map(a => ({ relevance: a.relevance, expectedWeight: a.expectedWeight })),
          item.candidates.map(c => ({ expectedWeight: c.expectedWeight })),
          jevRes.jofAffinity,
          currentCount,
          Boolean(forcedJofId)
        );

        return {
          jofId: item.jofId,
          jofText: item.jofText,
          mainSentimentName: item.mainSentimentName,
          intentionType: item.intentionType,
          intentionDescription: item.intentionDescription,
          score,
          tier,
          matchesCount: active.length,
          totalExpected: item.candidates.length,
          coverageRatio,
          averageRelevance,
          jofAffinity: jevRes.jofAffinity,
          activeAlignments: active.map(a => ({ id: a.subSentimentId, name: a.name, relevance: a.relevance }))
        } as JofEvaluationResult;
      } catch (err: any) {
        lastJevError = err?.message || String(err);
        return null;
      }
    });

    const chunkResults = await Promise.all(chunkPromises);
    for (const res of chunkResults) {
      if (res) results.push(res);
    }
  }

  if (fatalApiError) {
    throw new Error(fatalApiError);
  }

  results.sort((a, b) => b.score - a.score);

  if (results.length === 0) {
    if (lastJevError) {
      throw new Error(`Todas as avaliações da Jev Engine falharam. Último erro: ${lastJevError}`);
    }
    throw new Error('Nenhuma jornada atingiu pontuação mínima de ativação.');
  }

  const champion1 = results[0];
  const MIN_SCORE_OPTION2 = 6.0;

  let champion2 = results.find(
    r => r.jofId !== champion1.jofId &&
         r.mainSentimentName !== champion1.mainSentimentName &&
         r.score >= MIN_SCORE_OPTION2
  );

  if (!champion2) {
    champion2 = results.find(
      r => r.jofId !== champion1.jofId &&
           r.score >= MIN_SCORE_OPTION2
    );
  }

  const topSelections = [champion1];
  if (champion2) topSelections.push(champion2);

  return {
    movie: {
      id: movie.id,
      title: movie.title,
      year: movie.year,
      tmdbId: movie.tmdbId,
      slug: movie.slug || undefined,
      description: movie.description,
      keywords: movie.keywords
    },
    topSelections,
    allResults: results
  };
}

/**
 * Persiste as seleções aprovadas, reflexões, content warnings e vitrine
 */
export async function commitCurations(
  movieId: string,
  selections: JofEvaluationResult[],
  provider: AIProvider = 'deepseek',
  replaceExisting: boolean = false,
  verbose: boolean = false
): Promise<CurationSavedOutput> {
  if (verbose) {
    console.log(`\n💾 [4/4] Persistindo Curadoria e Gerando Vitrine...`);
  }

  const movie = await prisma.movie.findUnique({
    where: { id: movieId },
    select: {
      id: true,
      title: true,
      year: true,
      tmdbId: true,
      slug: true,
      description: true,
      keywords: true,
      genres: true,
      certification: true
    }
  });

  if (!movie || !movie.tmdbId) {
    throw new Error(`Filme ID ${movieId} não encontrado no banco.`);
  }

  if (replaceExisting) {
    const delSug = await prisma.movieSuggestionFlow.deleteMany({ where: { movieId: movie.id } });
    const delSent = await prisma.movieSentiment.deleteMany({ where: { movieId: movie.id } });
    if (verbose) {
      console.log(`   🧹 Modo --replace ativo: Removidos ${delSug.count} vínculo(s) antigos de jornada e ${delSent.count} sentimento(s).`);
    }
  }

  const allSubSentiments = await prisma.subSentiment.findMany();
  const dna = allSubSentiments.map(s => ({
    id: s.id,
    name: s.name,
    mainSentimentId: s.mainSentimentId
  }));

  const savedSuggestions: CurationSavedOutput['savedSuggestions'] = [];

  for (let idx = 0; idx < selections.length; idx++) {
    const item = selections[idx];
    const label = idx === 0 ? '1ª Opção (Principal)' : `2ª Opção (Humor Alternativo: ${item.mainSentimentName})`;
    const { reflection } = await saveSuggestionFlow(
      movie.id,
      item,
      {
        title: movie.title,
        year: movie.year,
        keywords: movie.keywords,
        description: movie.description
      },
      dna,
      label,
      provider,
      verbose
    );

    savedSuggestions.push({
      label,
      jofId: item.jofId,
      score: item.score,
      tier: item.tier,
      sentiment: item.mainSentimentName,
      intention: item.intentionType,
      journeyText: item.jofText,
      reflection
    });
  }

  // EmotionalEntryType
  try {
    const allMovieSentiments = await prisma.movieSentiment.findMany({
      where: { movieId: movie.id },
      include: { subSentiment: true }
    });
    const subNames = allMovieSentiments.map(ms => ms.subSentiment.name);
    const entryType = inferEntryType(subNames);
    await prisma.movie.update({
      where: { id: movie.id },
      data: { emotionalEntryType: entryType }
    });
    if (verbose) {
      console.log(`   🎭 EmotionalEntryType inferido: ${entryType}`);
    }
  } catch (err) {
    if (verbose) console.warn(`   ⚠️ Erro ao inferir emotionalEntryType: ${err}`);
  }

  // Content Warnings via Jev
  try {
    const warningsResult = await jevService.evaluateContentWarnings({
      title: movie.title,
      year: movie.year || undefined,
      genres: movie.genres,
      keywords: movie.keywords,
      description: movie.description || undefined,
      certification: movie.certification || undefined
    });

    if (warningsResult.success && warningsResult.warning) {
      await prisma.movie.update({
        where: { id: movie.id },
        data: { contentWarnings: warningsResult.warning }
      });
      if (verbose) {
        console.log(`   ⚠️ Content Warning (Jev): "${warningsResult.warning}" (Custo: $${warningsResult.cost?.toFixed(6) || '0.00004'})`);
      }
    }
  } catch (cwErr) {
    if (verbose) console.warn(`   ⚠️ Alerta de conteúdo: pulado (${cwErr})`);
  }

  // Landing Page Hook & Target Audience
  await generateLandingPageHook(
    movie.tmdbId,
    movie.title,
    movie.year,
    movie.genres,
    movie.keywords,
    movie.description,
    selections[0].mainSentimentName,
    provider,
    verbose
  );

  // Recalcular Ranking de Relevância
  try {
    await updateRelevanceRankingForMovie(movie.id);
    if (verbose) {
      console.log(`   🔄 Ranking de relevância recalculado.`);
    }
  } catch {
    // ignorar
  }

  return {
    movie: {
      id: movie.id,
      title: movie.title,
      year: movie.year,
      tmdbId: movie.tmdbId,
      slug: movie.slug || undefined,
      url: `https://vibesfilm.com/filme/${movie.slug || movie.id}`
    },
    savedSuggestions
  };
}
