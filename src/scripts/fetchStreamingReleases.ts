import 'dotenv/config';
import axios from 'axios';
import * as readline from 'readline';
import { spawnSync } from 'child_process';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TMDB_API_URL = process.env.TMDB_API_URL || 'https://api.themoviedb.org/3';

const MIN_RATING = 7.0;
const MIN_VOTES = 200;
const DEFAULT_DAYS = 365;

type ParsedArgs = Record<string, string | boolean>;

type ExistingMovieRef = {
  id: string;
  title: string;
  slug: string | null;
};

type ReleaseMovie = {
  tmdbId: number;
  title: string;
  originalTitle: string;
  year: number;
  releaseDate: string;
  overview: string;
  genres: string[];
  originalLanguage: string;
  posterPath: string | null;
  voteAverage: number;
  voteCount: number;
  popularity: number;
  providers: string[];
  isReadyForCuration: boolean;
  readinessIssues: string[];
  keywordsCount?: number;
  hasTrailer?: boolean;
  existsInDb?: boolean;
  movieId?: string | null;
  movieSlug?: string | null;
  existingMovieTitle?: string | null;
};

const GENRE_MAP: Record<number, string> = {
  28: 'Ação', 12: 'Aventura', 16: 'Animação', 35: 'Comédia', 80: 'Crime',
  99: 'Documentário', 18: 'Drama', 10751: 'Família', 14: 'Fantasia',
  36: 'História', 27: 'Terror', 10402: 'Música', 9648: 'Mistério',
  10749: 'Romance', 878: 'Ficção Científica', 10770: 'Telefilme',
  53: 'Thriller', 10752: 'Guerra', 37: 'Faroeste'
};

// Mapeamento de provedores suportados no Brasil
const PROVIDER_IDS: Record<string, number> = {
  'Netflix': 8,
  'Prime Video': 119,
  'Amazon': 119,
  'Disney+': 337,
  'Disney Plus': 337,
  'Disney': 337,
  'HBO Max': 1899,
  'HBO': 1899,
  'Max': 1899,
  'Globoplay': 307,
  'Apple TV+': 350,
  'Apple TV Plus': 350,
  'Paramount+': 531,
  'Paramount Plus': 531,
  'Telecine': 2156,
  'MUBI': 11,
  'MGM+': 1759,
  'MGM Plus': 1759,
  'MGM': 1759,
  'Claro Video': 167,
  'Oldflix': 499,
  'Looke': 47,
  'Google Play': 3,
  'Apple TV': 2,
  'Mercado Play': 2302
};

// Normaliza string: minusculas + remove acentos (ex: 'Video' -> 'video')
function normalize(str: string): string {
  return str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function parseArgs(): ParsedArgs {
  const args: ParsedArgs = {};
  const argv = process.argv.slice(2);

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;

    const option = arg.substring(2);
    const separatorIndex = option.indexOf('=');

    if (separatorIndex >= 0) {
      const key = option.substring(0, separatorIndex);
      const value = option.substring(separatorIndex + 1);
      args[key] = value;
      continue;
    }

    const nextArg = argv[index + 1];
    if (nextArg && !nextArg.startsWith('--')) {
      args[option] = nextArg;
      index++;
      continue;
    }

    args[option] = true;
  }

  return args;
}

function parseBooleanArg(value: string | boolean | undefined, defaultValue: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return defaultValue;

  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'y', 'sim', 's'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'n', 'nao', 'n?o'].includes(normalized)) return false;

  return defaultValue;
}

function formatDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

function subDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() - days);
  return result;
}

function parseNumberArg(value: string | boolean | undefined, fallback: number): number {
  if (typeof value !== 'string') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function getExistingMovieMap(rows: Array<{ id: string; tmdbId: number | null; title: string; slug: string | null }>) {
  const map = new Map<number, ExistingMovieRef>();
  for (const row of rows) {
    if (row.tmdbId == null) continue;
    map.set(row.tmdbId, {
      id: row.id,
      title: row.title,
      slug: row.slug
    });
  }
  return map;
}

async function fetchUpcoming(jsonOutput: boolean, minRating: number, pages: number): Promise<void> {
  if (!TMDB_API_KEY) {
    const errMsg = 'TMDB_API_KEY nao configurada no ambiente.';
    if (jsonOutput) console.log(JSON.stringify({ error: errMsg }));
    else console.error(errMsg);
    return;
  }

  if (!jsonOutput) {
    console.log('🎬 Modo: UPCOMING (Pré-estreias no cinema)');
    console.log(`📊 Rating mínimo: ${minRating} | Páginas: ${pages}`);
    console.log('⚠️  Atenção: Data de chegada no streaming não é conhecida antecipadamente.\n');
  }

  type UpcomingMovie = {
    tmdbId: number;
    title: string;
    originalTitle: string;
    releaseDate: string;
    overview: string;
    posterPath: string | null;
    voteAverage: number;
    voteCount: number;
    popularity: number;
    genres: string[];
  };

  const allMovies: UpcomingMovie[] = [];
  let page = 1;
  let totalPages = 1;

  do {
    try {
      const response = await axios.get(`${TMDB_API_URL}/movie/upcoming`, {
        params: {
          api_key: TMDB_API_KEY,
          language: 'pt-BR',
          region: 'BR',
          page
        }
      });

      const data = response.data as any;
      totalPages = data.total_pages || 1;

      if (!jsonOutput) console.log(`Página ${page}/${Math.min(totalPages, pages)} - ${(data.results || []).length} filmes encontrados`);

      for (const movie of (data.results || [])) {
        if ((movie.vote_count || 0) > 0 && movie.vote_average < minRating) continue;

        allMovies.push({
          tmdbId: movie.id,
          title: movie.title,
          originalTitle: movie.original_title,
          releaseDate: movie.release_date || 'A confirmar',
          overview: movie.overview || '',
          posterPath: movie.poster_path
            ? `https://image.tmdb.org/t/p/w500${movie.poster_path}`
            : null,
          voteAverage: movie.vote_average || 0,
          voteCount: movie.vote_count || 0,
          popularity: movie.popularity || 0,
          genres: (movie.genre_ids || []).map((id: number) => GENRE_MAP[id] || `Gênero ${id}`)
        });
      }

      page++;
    } catch (e) {
      if (!jsonOutput) console.error(`Erro na página ${page}:`, e);
      break;
    }
  } while (page <= totalPages && page <= pages);

  // Ordena por data de lançamento (mais próxima primeiro)
  allMovies.sort((a, b) => a.releaseDate.localeCompare(b.releaseDate));

  if (jsonOutput) {
    console.log(JSON.stringify(allMovies, null, 2));
    return;
  }

  console.log(`\n🎯 ${allMovies.length} pré-estreia(s) no radar:\n`);
  console.log('━'.repeat(70));

  for (const movie of allMovies) {
    const rating = movie.voteAverage > 0 ? `⭐ ${movie.voteAverage.toFixed(1)}` : '⭐ Sem avaliação';
    const genres = movie.genres.length > 0 ? movie.genres.join(', ') : 'Gênero desconhecido';
    console.log(`🎬 ${movie.title} (${movie.releaseDate})`);
    console.log(`   ${rating} | 🎭 ${genres}`);
    if (movie.overview) console.log(`   📖 ${movie.overview.substring(0, 120)}...`);
    console.log(`   🔗 https://www.themoviedb.org/movie/${movie.tmdbId}`);
    console.log('━'.repeat(70));
  }

  console.log(`\n💡 Dica: Esses filmes chegarão no streaming entre 45 e 90 dias após a estreia no cinema.`);
}

async function main() {
  const args = parseArgs();
  const jsonOutput = parseBooleanArg(args.json, false);
  const mode = typeof args.mode === 'string' ? args.mode.toLowerCase() : 'streaming';

  const minRating = parseNumberArg(args.min_rating, MIN_RATING);
  const minVotes = parseNumberArg(args.min_votes, MIN_VOTES);
  const daysToSearch = parseNumberArg(args.days, DEFAULT_DAYS);
  const upcomingPages = parseNumberArg(args.pages, 3);
  const maxStreamingPages = Math.max(1, parseNumberArg(args.pages, 5));
  const sortArg = typeof args.sort === 'string' ? args.sort.trim().toLowerCase() : 'rating';
  const sortMap: Record<string, string> = {
    rating: 'vote_average.desc',
    popularity: 'popularity.desc',
    popular: 'popularity.desc',
    recent: 'primary_release_date.desc',
    date: 'primary_release_date.desc',
    release: 'primary_release_date.desc'
  };
  const sortBy = sortMap[sortArg] || 'vote_average.desc';

  // Modo upcoming: busca pré-estreias no cinema
  if (mode === 'upcoming') {
    await fetchUpcoming(jsonOutput, minRating, upcomingPages);
    return;
  }

  const includeExistingArg = args['include-existing'] ?? args.include_existing;
  const onlyNewArg = args['only-new'] ?? args.only_new;

  let onlyNew = parseBooleanArg(onlyNewArg, true);
  const includeExisting = parseBooleanArg(includeExistingArg, false);
  if (includeExisting && onlyNewArg === undefined) {
    onlyNew = false;
  }

  if (!TMDB_API_KEY) {
    const errMsg = 'TMDB_API_KEY nao configurada no ambiente.';
    if (jsonOutput) console.log(JSON.stringify({ error: errMsg }));
    else console.error(errMsg);
    return;
  }

  const allTime = parseBooleanArg(args['all-time'] ?? args.all_time, false);
  const startDate = formatDate(subDays(new Date(), daysToSearch));
  if (!jsonOutput) {
    if (allTime) console.log(`📅 Filtrando: TODO O TEMPO (melhores do catálogo, ignorando data de lançamento)`);
    else console.log(`📅 Filtrando a partir de: ${startDate} (ultimos ${daysToSearch} dias no cinema)`);
  }

  // --- Resolucao do Provedor ---
  let providerIds: number[] = [];
  let selectedProviders: string[] = [];

  if (args.providers) {
    const providerInput = String(args.providers).trim();
    // Busca exata primeiro, depois por substring (normalizado)
    const exactKey = Object.keys(PROVIDER_IDS).find(
      k => normalize(k) === normalize(providerInput)
    );
    const partialKey = !exactKey
      ? Object.keys(PROVIDER_IDS).find(k =>
        normalize(k).includes(normalize(providerInput)) ||
        normalize(providerInput).includes(normalize(k))
      )
      : undefined;

    const resolvedKey = exactKey || partialKey;
    if (resolvedKey) {
      providerIds.push(PROVIDER_IDS[resolvedKey]);
      selectedProviders.push(resolvedKey);
    } else {
      const errMsg = `Provedor nao reconhecido: "${providerInput}". Use um dos: ${Object.keys(PROVIDER_IDS).join(', ')}`;
      if (jsonOutput) console.log(JSON.stringify({ error: errMsg }));
      else console.error(errMsg);
      return;
    }
  } else {
    providerIds = [...new Set(Object.values(PROVIDER_IDS))];
    selectedProviders = Object.keys(PROVIDER_IDS);
  }

  let page = 1;
  let totalPages = 1;
  const providerFilter = providerIds.join('|');
  const candidateMovies: ReleaseMovie[] = [];

  if (!jsonOutput) {
    console.log(`Buscando filmes em: ${selectedProviders.join(', ')}`);
    console.log(`Rating minimo: ${minRating} | Votos minimos: ${minVotes} | Ordem: ${sortBy} | Max paginas: ${maxStreamingPages}`);
  }

  do {
    try {
      const params: Record<string, string | number | boolean> = {
        api_key: TMDB_API_KEY,
        language: 'pt-BR',
        sort_by: sortBy,
        include_adult: false,
        include_video: false,
        page,
        watch_region: 'BR',
        with_watch_providers: providerFilter,
        'vote_count.gte': minVotes,
        'vote_average.gte': minRating
      };

      if (!allTime) {
        params['primary_release_date.gte'] = startDate;
      }

      const response = await axios.get(`${TMDB_API_URL}/discover/movie`, { params });
      const data = response.data as any;
      const results = data.results || [];
      totalPages = data.total_pages || 1;

      if (!jsonOutput) console.log(`Pagina ${page}/${Math.min(totalPages, maxStreamingPages)} - ${results.length} filmes`);

      for (const movie of results) {
        const processed = await processMovie(
          movie,
          selectedProviders,
          minRating,
          parseBooleanArg(args['check-ready'] ?? args.check_ready, false)
        );
        if (processed) candidateMovies.push(processed);
      }

      page++;
    } catch (e) {
      if (!jsonOutput) console.error(`Erro na pagina ${page}:`, e);
      break;
    }
  } while (page <= totalPages && page <= maxStreamingPages);

  const uniqueTmdbIds = [...new Set(candidateMovies.map(movie => movie.tmdbId))];
  const existingRows = uniqueTmdbIds.length > 0
    ? await prisma.movie.findMany({
      where: { tmdbId: { in: uniqueTmdbIds } },
      select: {
        id: true,
        tmdbId: true,
        title: true,
        slug: true
      }
    })
    : [];

  const existingMovieMap = getExistingMovieMap(existingRows);

  const validatedMovies = candidateMovies.map(movie => {
    const existing = existingMovieMap.get(movie.tmdbId);

    return {
      ...movie,
      existsInDb: !!existing,
      movieId: existing?.id ?? null,
      movieSlug: existing?.slug ?? null,
      existingMovieTitle: existing?.title ?? null
    };
  });

  const compactOutput = parseBooleanArg(args.compact, false);
  const onlyReady = parseBooleanArg(args['only-ready'] ?? args.only_ready, false);
  const pickMode = parseBooleanArg(args.pick ?? args.interactive, false);
  const curateProvider = typeof args.provider === 'string' ? args.provider.trim() : '';
  const excludeGenresRaw = typeof (args['exclude-genres'] ?? args.exclude_genres) === 'string'
    ? String(args['exclude-genres'] ?? args.exclude_genres)
    : '';
  const excludedGenres = excludeGenresRaw
    .split(',')
    .map(g => normalize(g.trim()))
    .filter(Boolean);

  const finalMoviesBase = onlyNew
    ? validatedMovies.filter(movie => !movie.existsInDb)
    : validatedMovies;

  const finalMoviesByGenre = excludedGenres.length > 0
    ? finalMoviesBase.filter(movie =>
        !movie.genres.some(g => excludedGenres.includes(normalize(g)))
      )
    : finalMoviesBase;

  const finalMovies = onlyReady
    ? finalMoviesByGenre.filter(movie => movie.isReadyForCuration)
    : finalMoviesByGenre;

  if (jsonOutput) {
    console.log(JSON.stringify(finalMovies, null, 2));
    return;
  }

  const existingCount = validatedMovies.filter(movie => movie.existsInDb).length;
  const newCount = validatedMovies.length - existingCount;
  const readyCount = finalMovies.filter(movie => movie.isReadyForCuration).length;

  console.log(`Validacao DB: ${validatedMovies.length} candidatos (com streaming BR) | ${newCount} novos | ${existingCount} existentes`);
  if (excludedGenres.length > 0) {
    console.log(`Filtro gêneros excluídos (${excludeGenresRaw}): ${finalMoviesByGenre.length} restantes`);
  }
  if (onlyReady) {
    console.log(`Filtro prontidão (--only-ready): ${finalMovies.length} prontos para curadoria`);
  }
  console.log(`Resultado final: ${finalMovies.length} filmes (${readyCount} prontos | onlyNew=${onlyNew})`);

  if (compactOutput) {
    finalMovies.forEach((movie, idx) => {
      const status = movie.existsInDb
        ? `[EXISTE id=${movie.movieId ?? '-'} tmdb=${movie.tmdbId}]`
        : `[NOVO tmdb=${movie.tmdbId}]`;
      const readyTag = movie.isReadyForCuration
        ? '🟢 Pronto'
        : `🟡 ${movie.readinessIssues.join(', ')}`;

      console.log(`  ${idx + 1}. ${status} ${movie.title} (${movie.year}) rating=${movie.voteAverage} votos=${movie.voteCount} | ${readyTag} | providers=${movie.providers.join(', ')}`);
    });
    if (pickMode && finalMovies.length > 0) {
      await runInteractivePick(finalMovies, curateProvider);
    }
    return;
  }

  console.log('━'.repeat(80));
  finalMovies.forEach((movie, idx) => {
    const status = movie.existsInDb
      ? `[EXISTE id=${movie.movieId ?? '-'} tmdb=${movie.tmdbId}]`
      : `[NOVO tmdb=${movie.tmdbId}]`;
    const genresStr = movie.genres.length > 0 ? movie.genres.join(', ') : 'N/A';
    const overviewStr = movie.overview
      ? (movie.overview.length > 200 ? movie.overview.substring(0, 197).trim() + '...' : movie.overview)
      : 'Sinopse indisponível em PT-BR no TMDB.';
    const extraMeta =
      movie.keywordsCount !== undefined
        ? ` (${movie.keywordsCount} keywords, ${movie.hasTrailer ? 'com trailer' : 'sem trailer'})`
        : '';
    const readyStr = movie.isReadyForCuration
      ? `🟢 Pronto para curar${extraMeta}`
      : `🟡 Atenção: ${movie.readinessIssues.join(', ')}${extraMeta}`;

    console.log(`${idx + 1}. ${status} ${movie.title} (${movie.year})`);
    console.log(`   ⭐ ${movie.voteAverage.toFixed(2)} (${movie.voteCount} votos) | 🎭 ${genresStr} | 🌐 ${movie.originalLanguage} | 📺 ${movie.providers.join(', ')}`);
    console.log(`   ${readyStr}`);
    console.log(`   📖 ${overviewStr}`);
    if (!movie.existsInDb) {
      console.log(`   👉 npx ts-node src/scripts/curateMovie.ts --tmdbId=${movie.tmdbId}`);
    }
    console.log('━'.repeat(80));
  });

  if (pickMode && finalMovies.length > 0) {
    await runInteractivePick(finalMovies, curateProvider);
  }
}

function askQuestion(rl: readline.Interface, promptText: string): Promise<string> {
  return new Promise(resolve => {
    rl.question(promptText, answer => resolve(answer.trim()));
  });
}

function parseSelectionIndices(input: string, maxLength: number): number[] {
  const cleaned = input.trim().toLowerCase();
  if (!cleaned || ['0', 'q', 'quit', 'sair', 'exit'].includes(cleaned)) {
    return [];
  }
  if (['all', 'todos', 'tudo', '*'].includes(cleaned)) {
    return Array.from({ length: maxLength }, (_, i) => i);
  }

  const selected = new Set<number>();
  const tokens = cleaned.split(/[\s,;]+/).filter(Boolean);

  for (const token of tokens) {
    const rangeMatch = token.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const start = Math.max(1, parseInt(rangeMatch[1], 10));
      const end = Math.min(maxLength, parseInt(rangeMatch[2], 10));
      for (let n = Math.min(start, end); n <= Math.max(start, end); n++) {
        if (n >= 1 && n <= maxLength) selected.add(n - 1);
      }
      continue;
    }

    const num = parseInt(token, 10);
    if (!Number.isNaN(num) && num >= 1 && num <= maxLength) {
      selected.add(num - 1);
    }
  }

  return Array.from(selected).sort((a, b) => a - b);
}

function printBatchCommands(selectedMovies: ReleaseMovie[], providerFlag: string): void {
  const entries = selectedMovies
    .map(m => {
      const safeLabel = `${m.title} (${m.year})`
        .replace(/"/g, '\\"')
        .replace(/'/g, "'\\''");
      return `  "${m.tmdbId}|${safeLabel}"`;
    })
    .join('\n');

  console.log('\n📋 === COMANDO PARA EXECUTAR NA VPS (DOCKER) ===\n');
  console.log(`docker exec -it $(docker ps -q -f name=vibesfilm-moviesfback | head -n 1) bash -c '
movies=(
${entries}
)
for item in "\${movies[@]}"; do
  tmdbId="\${item%%|*}"
  label="\${item#*|}"
  echo "=== Curando: $label [tmdbId=$tmdbId] ==="
  npx ts-node src/scripts/curateMovie.ts --tmdbId="$tmdbId"${providerFlag} || echo "ERRO em: $label"
done
'`);

  console.log('\n📋 === COMANDO DIRETO (LOCAL / DENTRO DO CONTAINER) ===\n');
  const ids = selectedMovies.map(m => m.tmdbId).join(' ');
  console.log(`for id in ${ids}; do npx ts-node src/scripts/curateMovie.ts --tmdbId=$id${providerFlag}; done\n`);
}

async function runInteractivePick(movies: ReleaseMovie[], curateProvider: string): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  try {
    console.log('\n🎯 MODO INTERATIVO (--pick)');
    const rawSelection = await askQuestion(
      rl,
      `Digite os números para adicionar (ex: 1,3,5 ou 1-4 ou "all" | Enter para sair): `
    );

    const indices = parseSelectionIndices(rawSelection, movies.length);
    if (indices.length === 0) {
      console.log('Nenhum filme selecionado. Encerrando.');
      return;
    }

    const selectedMovies = indices.map(i => movies[i]);
    console.log(`\n✅ ${selectedMovies.length} filme(s) selecionado(s):`);
    selectedMovies.forEach((m, i) => {
      console.log(`   ${i + 1}. ${m.title} (${m.year}) [tmdbId=${m.tmdbId}]`);
    });

    const action = await askQuestion(
      rl,
      `\nO que deseja fazer?\n  [1] Executar curateMovie.ts agora (sequencial)\n  [2] Apenas gerar o bloco de comando em lote\nEscolha (1/2, padrão=2): `
    );

    rl.close();

    const providerFlag = curateProvider ? ` --provider=${curateProvider}` : '';

    if (action === '1' || action.toLowerCase() === 'e') {
      console.log(`\n🚀 Executando curadoria para ${selectedMovies.length} filme(s)...\n`);
      for (let i = 0; i < selectedMovies.length; i++) {
        const movie = selectedMovies[i];
        console.log(`\n[${i + 1}/${selectedMovies.length}] 🎬 ${movie.title} (${movie.year}) [tmdbId=${movie.tmdbId}]`);
        const args = ['ts-node', 'src/scripts/curateMovie.ts', `--tmdbId=${movie.tmdbId}`];
        if (curateProvider) args.push(`--provider=${curateProvider}`);

        const result = spawnSync('npx', args, { stdio: 'inherit' });
        if (result.status !== 0) {
          console.error(`❌ Falha ao curar "${movie.title}" (status=${result.status}). Continuando...`);
        }
      }
      console.log('\n🏁 Lote finalizado!');
      return;
    }

    printBatchCommands(selectedMovies, providerFlag);
  } finally {
    rl.close();
  }
}

async function processMovie(
  tmdbMovie: any,
  targetProviders: string[],
  minRating: number,
  checkReady: boolean = false
): Promise<ReleaseMovie | null> {
  if (!tmdbMovie.release_date) return null;

  // Filtro de rating antecipado (TMDB ja filtra, mas mantemos consistencia)
  if (tmdbMovie.vote_average < minRating) return null;

  let availableProviders: string[] = [];
  let keywordsCount: number | undefined;
  let hasTrailer: boolean | undefined;

  try {
    let brProviders: any = null;

    if (checkReady) {
      const detailRes = await axios.get(`${TMDB_API_URL}/movie/${tmdbMovie.id}`, {
        params: {
          api_key: TMDB_API_KEY,
          language: 'pt-BR',
          append_to_response: 'watch/providers,keywords,videos'
        }
      });
      const detailData = detailRes.data as any;
      brProviders = detailData['watch/providers']?.results?.BR;
      const kwList = detailData.keywords?.keywords || [];
      keywordsCount = Array.isArray(kwList) ? kwList.length : 0;
      const vids = detailData.videos?.results || [];
      hasTrailer = Array.isArray(vids) && vids.some((v: any) => v.site === 'YouTube');
    } else {
      const providerRes = await axios.get(
        `${TMDB_API_URL}/movie/${tmdbMovie.id}/watch/providers`,
        { params: { api_key: TMDB_API_KEY } }
      );
      const data = providerRes.data as any;
      brProviders = data.results?.BR;
    }

    if (brProviders && Array.isArray(brProviders.flatrate)) {
      const flatrateIds = brProviders.flatrate.map((p: any) => p.provider_id);
      const seenProviderIds = new Set<number>();
      availableProviders = Object.keys(PROVIDER_IDS).filter(key => {
        const pid = PROVIDER_IDS[key];
        if (!flatrateIds.includes(pid)) return false;
        if (targetProviders.length > 0 && !targetProviders.includes(key)) return false;
        if (seenProviderIds.has(pid)) return false;
        seenProviderIds.add(pid);
        return true;
      });
    }
  } catch {
    return null;
  }

  // Exige pelo menos 1 streaming por assinatura ativo no Brasil (BR.flatrate)
  if (availableProviders.length === 0) {
    return null;
  }

  const genres = Array.isArray(tmdbMovie.genre_ids)
    ? tmdbMovie.genre_ids.map((id: number) => GENRE_MAP[id]).filter(Boolean)
    : [];

  const readinessIssues: string[] = [];
  const overviewLen = (tmdbMovie.overview || '').trim().length;
  if (overviewLen < 60) {
    readinessIssues.push(overviewLen === 0 ? 'sem sinopse PT-BR' : 'sinopse muito curta');
  }
  if (!tmdbMovie.poster_path) {
    readinessIssues.push('sem pôster');
  }
  if (checkReady && keywordsCount !== undefined && keywordsCount < 3) {
    readinessIssues.push(`poucas keywords (${keywordsCount})`);
  }

  return {
    tmdbId: tmdbMovie.id,
    title: tmdbMovie.title,
    originalTitle: tmdbMovie.original_title,
    year: parseInt(tmdbMovie.release_date.split('-')[0]),
    releaseDate: tmdbMovie.release_date,
    overview: tmdbMovie.overview,
    genres,
    originalLanguage: tmdbMovie.original_language || 'N/A',
    posterPath: tmdbMovie.poster_path
      ? `https://image.tmdb.org/t/p/w500${tmdbMovie.poster_path}`
      : null,
    voteAverage: tmdbMovie.vote_average,
    voteCount: tmdbMovie.vote_count,
    popularity: tmdbMovie.popularity,
    providers: availableProviders,
    isReadyForCuration: readinessIssues.length === 0,
    readinessIssues,
    keywordsCount,
    hasTrailer
  };
}

main().catch(e => {
  console.error(e);
}).finally(() => prisma.$disconnect());
