import './scripts-helper';
import { prismaApp as prisma } from '../prisma';
import { createAIProvider, getDefaultConfig, AIProvider } from '../utils/aiProvider';

const DEFAULT_DURATION_DAYS = 2;
const MIN_ROTATION_SCORE = 7.2;

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function startOfDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfWindow(startDate: Date, durationDays: number): Date {
  const end = addDays(startOfDay(startDate), durationDays);
  end.setMilliseconds(end.getMilliseconds() - 1);
  return end;
}

function formatDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

interface GeneratedCopy {
  buttonTitle: string;
  buttonMicrocopy: string;
  headerPhrase: string;
}

async function generateEditorialCopy(
  jof: {
    id: number;
    text: string;
    sentimentName: string;
    intentionType: string;
  },
  movies: Array<{ title: string; year: number | null }>,
  provider: AIProvider
): Promise<GeneratedCopy> {
  const config = getDefaultConfig(provider);
  const ai = createAIProvider(config);

  const movieLabels = movies.map(m => `${m.title} (${m.year || 'N/A'})`).join(', ');
  const systemPrompt =
    'Você é um redator editorial do VibesFilm, especializado em curadoria emocional de cinema em português do Brasil.';
  const prompt = `Crie os textos curtos de vitrine para uma curadoria emocional diária (DailyCuration).

Dados da jornada:
- Humor inicial: ${jof.sentimentName}
- Intenção: ${jof.intentionType}
- Descrição da jornada: "${jof.text}"
- 3 filmes selecionados: ${movieLabels}

Regras estritas de estilo:
1. buttonTitle: 2 a 4 palavras no máximo, título curto e convidativo para botão (ex: "Pausa de Serenidade", "Fôlego para Recomeçar", "Riso Sem Pressa").
2. buttonMicrocopy: frase curtíssima de apoio até 55 caracteres (ex: "3 filmes para desacelerar o ritmo").
3. headerPhrase: frase editorial poética e direta em 1 linha, até 85 caracteres, terminando com ponto final (ex: "Um respiro acolhedor para desacelerar o mundo e aquecer o peito.").
4. Nunca cite nomes de filmes nos textos.

Retorne APENAS um JSON válido com as chaves: buttonTitle, buttonMicrocopy, headerPhrase.`;

  try {
    const res = await ai.generateResponseWithFallback(systemPrompt, prompt, {
      maxTokens: 200,
      temperature: 0.7
    });

    if (res.success && res.content) {
      const cleaned = res.content.replace(/```json|```/gi, '').trim();
      const parsed = JSON.parse(cleaned);
      if (parsed.buttonTitle && parsed.buttonMicrocopy && parsed.headerPhrase) {
        return {
          buttonTitle: String(parsed.buttonTitle).slice(0, 250).trim(),
          buttonMicrocopy: String(parsed.buttonMicrocopy).slice(0, 250).trim(),
          headerPhrase: String(parsed.headerPhrase).slice(0, 250).trim()
        };
      }
    }
  } catch {
    // Fallback determinístico caso a IA falhe
  }

  return {
    buttonTitle: `${jof.sentimentName}: Pausa`,
    buttonMicrocopy: `3 filmes selecionados para o seu momento`,
    headerPhrase: `${jof.text.replace(/[?.!]+$/, '')}.`
  };
}

/**
 * Seleciona os 3 melhores filmes elegíveis para uma JOF evitando repetições
 */
async function pickThreeMoviesForJof(
  jofId: number,
  excludedMovieIds: Set<string>,
  previousMovieIds: Set<string> = new Set()
): Promise<Array<{ id: string; title: string; year: number | null; score: number }>> {
  const candidates = await prisma.movieSuggestionFlow.findMany({
    where: {
      journeyOptionFlowId: jofId,
      movie: {
        platforms: { some: {} },
        slug: { not: null }
      }
    },
    orderBy: { relevanceScore: 'desc' },
    take: 50,
    select: {
      relevanceScore: true,
      movie: {
        select: {
          id: true,
          title: true,
          year: true
        }
      }
    }
  });

  const mapped = candidates
    .filter(c => c.movie && Number(c.relevanceScore || 0) >= MIN_ROTATION_SCORE)
    .map(c => ({
      id: c.movie.id,
      title: c.movie.title,
      year: c.movie.year,
      score: Number(c.relevanceScore || 0)
    }));

  // 1ª prioridade: filmes fora de excludedMovieIds E fora de previousMovieIds
  const fresh = mapped.filter(m => !excludedMovieIds.has(m.id) && !previousMovieIds.has(m.id));
  if (fresh.length >= 3) {
    return fresh.slice(0, 3);
  }

  // 2ª prioridade: completa com filmes que ao menos não repetem os da própria curadoria anterior
  const notPrevious = mapped.filter(
    m => !previousMovieIds.has(m.id) && !fresh.some(f => f.id === m.id)
  );
  const combined = [...fresh, ...notPrevious];
  if (combined.length >= 3) {
    return combined.slice(0, 3);
  }

  // 3ª prioridade: fallback para os top 3 da JOF se o pool for muito pequeno
  const remaining = mapped.filter(m => !combined.some(c => c.id === m.id));
  return [...combined, ...remaining].slice(0, 3);
}

async function handleLinkExisting(apply: boolean) {
  const curations = await prisma.dailyCuration.findMany({
    where: { jofId: null },
    orderBy: { id: 'asc' }
  });

  if (curations.length === 0) {
    console.log('✅ Todas as DailyCurations já possuem jofId vinculado.');
    return;
  }

  console.log(`\n🔗 Vinculando jofId em ${curations.length} curadoria(s) existente(s)...\n`);

  for (const dc of curations) {
    const validUuids = dc.movieIds.filter(id =>
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    );
    if (validUuids.length === 0) continue;

    const rows = await prisma.$queryRaw<
      Array<{ jof_id: number; matches: bigint; total_score: number }>
    >`
      SELECT
        msf."journeyOptionFlowId" AS jof_id,
        COUNT(DISTINCT msf."movieId") AS matches,
        COALESCE(SUM(msf."relevanceScore"), 0)::float AS total_score
      FROM "MovieSuggestionFlow" msf
      WHERE msf."movieId" = ANY(${validUuids}::uuid[])
      GROUP BY msf."journeyOptionFlowId"
      ORDER BY matches DESC, total_score DESC
      LIMIT 1
    `;

    const best = rows[0];
    if (!best) {
      console.log(`⚠️  #${dc.id} "${dc.buttonTitle}": nenhum JOF em comum encontrado.`);
      continue;
    }

    const jof = await prisma.journeyOptionFlow.findUnique({
      where: { id: best.jof_id },
      select: { text: true }
    });

    console.log(
      `   #${dc.id} "${dc.buttonTitle}" ➔ JOF ${best.jof_id} (${Number(best.matches)}/3 filmes | "${jof?.text || ''}")`
    );

    if (apply) {
      await prisma.dailyCuration.update({
        where: { id: dc.id },
        data: { jofId: best.jof_id }
      });
    }
  }

  if (!apply) {
    console.log('\n👁️  Modo preview. Adicione --apply para gravar no banco.');
  }
}

async function handleExpand(count: number, durationDays: number, provider: AIProvider, apply: boolean) {
  const existing = await prisma.dailyCuration.findMany({
    orderBy: { endDate: 'desc' }
  });

  const usedJofIds = new Set<number>(
    existing.map(c => c.jofId).filter((id): id is number => typeof id === 'number')
  );
  const usedMovieIds = new Set<string>();
  existing.forEach(c => c.movieIds.forEach(id => usedMovieIds.add(id)));

  // Buscar JOFs terminais elegíveis com seus relacionamentos
  const allJofs = await prisma.journeyOptionFlow.findMany({
    where: { isEndState: true },
    include: {
      journeyStepFlow: {
        include: {
          journeyFlow: { include: { mainSentiment: true } },
          emotionalIntentionJourneySteps: {
            include: {
              emotionalIntention: { include: { mainSentiment: true } }
            }
          }
        }
      },
      _count: {
        select: { movieSuggestions: true }
      }
    }
  });

  const candidateJofs = allJofs
    .filter(j => !usedJofIds.has(j.id) && j._count.movieSuggestions >= 6)
    .sort((a, b) => b._count.movieSuggestions - a._count.movieSuggestions);

  console.log(
    `\n🚀 Expandindo DailyCuration (+${count} registros | duração=${durationDays} dias | JOFs inéditas elegíveis=${candidateJofs.length})\n`
  );

  let cursorStart =
    existing.length > 0
      ? startOfDay(addDays(existing[0].endDate, 1))
      : startOfDay(new Date());

  let created = 0;

  for (const jof of candidateJofs) {
    if (created >= count) break;

    const picked = await pickThreeMoviesForJof(jof.id, usedMovieIds);
    if (picked.length < 3) continue;

    // Exige média razoável para garantir qualidade editorial
    const avgScore = picked.reduce((acc, m) => acc + m.score, 0) / picked.length;
    if (avgScore < 7.5) continue;

    const eij = jof.journeyStepFlow?.emotionalIntentionJourneySteps?.[0]?.emotionalIntention;
    const mainSent = eij?.mainSentiment || jof.journeyStepFlow?.journeyFlow?.mainSentiment;
    const sentimentName = mainSent?.name || 'Geral';
    const intentionType = eij?.intentionType || 'GERAL';

    const copy = await generateEditorialCopy(
      {
        id: jof.id,
        text: jof.text,
        sentimentName,
        intentionType
      },
      picked,
      provider
    );

    const startDate = new Date(cursorStart);
    const endDate = endOfWindow(startDate, durationDays);

    console.log(
      `   +${created + 1}. [JOF ${jof.id}] "${copy.buttonTitle}" (${formatDate(startDate)} → ${formatDate(endDate)})`
    );
    console.log(`      💬 "${copy.headerPhrase}"`);
    console.log(
      `      🎬 ${picked.map(m => `${m.title} (${m.score.toFixed(2)})`).join(' | ')}`
    );

    picked.forEach(m => usedMovieIds.add(m.id));
    cursorStart = startOfDay(addDays(endDate, 1));
    created++;

    if (apply) {
      await prisma.dailyCuration.create({
        data: {
          jofId: jof.id,
          buttonTitle: copy.buttonTitle,
          buttonMicrocopy: copy.buttonMicrocopy,
          headerPhrase: copy.headerPhrase,
          movieIds: picked.map(m => m.id),
          isActive: true,
          startDate,
          endDate,
          priority: 1
        }
      });
    }
  }

  console.log(`\n✅ Total planejado/criado: ${created} nova(s) curadoria(s).`);
  if (!apply) {
    console.log('👁️  Modo preview. Adicione --apply para gravar no banco.');
  }
}

async function handleRotateExpired(durationDays: number, apply: boolean) {
  const now = new Date();
  const allCurations = await prisma.dailyCuration.findMany({
    where: { isActive: true },
    orderBy: { endDate: 'asc' }
  });

  const expired = allCurations.filter(c => c.endDate < now);
  if (expired.length === 0) {
    console.log('✅ Nenhuma curadoria expirada para rotacionar no momento.');
    return;
  }

  const activeOrFuture = allCurations.filter(c => c.endDate >= now);
  const lastEndDate =
    activeOrFuture.length > 0
      ? activeOrFuture[activeOrFuture.length - 1].endDate
      : now;

  let cursorStart = startOfDay(addDays(lastEndDate, 1));

  // Evitar colisão com filmes já escalados nas curadorias ativas/futuras
  const reservedMovieIds = new Set<string>();
  activeOrFuture.forEach(c => c.movieIds.forEach(id => reservedMovieIds.add(id)));

  console.log(`\n🔄 Rotacionando ${expired.length} curadoria(s) expirada(s) (${durationDays} dias cada)...\n`);

  for (const dc of expired) {
    const startDate = new Date(cursorStart);
    const endDate = endOfWindow(startDate, durationDays);
    let newMovieIds = dc.movieIds;
    let movieSummary = '(sem jofId — mantidos filmes atuais)';

    if (dc.jofId) {
      const previousSet = new Set(dc.movieIds);
      const picked = await pickThreeMoviesForJof(dc.jofId, reservedMovieIds, previousSet);
      if (picked.length === 3) {
        newMovieIds = picked.map(m => m.id);
        picked.forEach(m => reservedMovieIds.add(m.id));
        movieSummary = picked.map(m => `${m.title} (${m.score.toFixed(2)})`).join(' | ');
      }
    }

    console.log(
      `   #${dc.id} "${dc.buttonTitle}" [JOF ${dc.jofId ?? '?'}] (${formatDate(startDate)} → ${formatDate(endDate)})`
    );
    console.log(`      🎬 Novos filmes: ${movieSummary}`);

    cursorStart = startOfDay(addDays(endDate, 1));

    if (apply) {
      await prisma.dailyCuration.update({
        where: { id: dc.id },
        data: {
          movieIds: newMovieIds,
          startDate,
          endDate
        }
      });
    }
  }

  if (!apply) {
    console.log('\n👁️  Modo preview. Adicione --apply para gravar no banco.');
  }
}

async function handleRebalanceDates(durationDays: number, apply: boolean) {
  const curations = await prisma.dailyCuration.findMany({
    where: { isActive: true },
    orderBy: [{ startDate: 'asc' }, { id: 'asc' }]
  });

  if (curations.length === 0) {
    console.log('⚠️  Nenhuma curadoria ativa encontrada.');
    return;
  }

  let cursorStart = startOfDay(new Date());
  console.log(
    `\n📅 Rebalanceando ${curations.length} curadoria(s) em blocos contínuos de ${durationDays} dias a partir de ${formatDate(cursorStart)}...\n`
  );

  for (const dc of curations) {
    const startDate = new Date(cursorStart);
    const endDate = endOfWindow(startDate, durationDays);
    console.log(`   #${dc.id} "${dc.buttonTitle}": ${formatDate(startDate)} → ${formatDate(endDate)}`);

    cursorStart = startOfDay(addDays(endDate, 1));

    if (apply) {
      await prisma.dailyCuration.update({
        where: { id: dc.id },
        data: { startDate, endDate }
      });
    }
  }

  if (!apply) {
    console.log('\n👁️  Modo preview. Adicione --apply para gravar no banco.');
  }
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const linkExisting = args.includes('--link-existing');
  const rotateExpired = args.includes('--rotate-expired');
  const rebalanceDates = args.includes('--rebalance-dates');

  let expandCount = 0;
  let durationDays = DEFAULT_DURATION_DAYS;
  let provider: AIProvider = 'deepseek';

  for (const arg of args) {
    if (arg.startsWith('--expand=')) {
      expandCount = parseInt(arg.split('=')[1], 10) || 0;
    } else if (arg.startsWith('--days=')) {
      durationDays = Math.max(1, parseInt(arg.split('=')[1], 10) || DEFAULT_DURATION_DAYS);
    } else if (arg.startsWith('--provider=')) {
      const p = arg.split('=')[1].toLowerCase();
      if (p === 'deepseek' || p === 'openai' || p === 'gemini') {
        provider = p as AIProvider;
      }
    }
  }

  if (!linkExisting && expandCount === 0 && !rotateExpired && !rebalanceDates) {
    console.log(`
🎬 GERENCIADOR DE DAILY CURATIONS (Expansão + Rotação)
========================================================
Uso (por padrão roda em preview; adicione --apply para gravar):

  1. Vincular jofId nas curadorias atuais:
     npx ts-node src/scripts/manageDailyCurations.ts --link-existing --apply

  2. Dobrar registros (ex: criar +26 curadorias inéditas de 2 dias cada):
     npx ts-node src/scripts/manageDailyCurations.ts --expand=26 --days=2 --apply

  3. Rotacionar filmes e renovar curadorias expiradas (2 dias cada):
     npx ts-node src/scripts/manageDailyCurations.ts --rotate-expired --days=2 --apply

  4. Reajustar todas as janelas para blocos contínuos de 2 dias a partir de hoje:
     npx ts-node src/scripts/manageDailyCurations.ts --rebalance-dates --days=2 --apply
`);
    process.exit(0);
  }

  if (linkExisting) {
    await handleLinkExisting(apply);
  }
  if (expandCount > 0) {
    await handleExpand(expandCount, durationDays, provider, apply);
  }
  if (rotateExpired) {
    await handleRotateExpired(durationDays, apply);
  }
  if (rebalanceDates) {
    await handleRebalanceDates(durationDays, apply);
  }
}

main()
  .catch(err => {
    console.error('❌ Erro fatal:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
