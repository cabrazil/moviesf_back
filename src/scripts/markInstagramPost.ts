import './scripts-helper';
import { prismaApp as prisma } from '../prisma';

function parseArgs() {
  const args = process.argv.slice(2);
  let title: string | undefined;
  let year: number | undefined;
  let slug: string | undefined;
  let tmdbId: number | undefined;
  let unmark = false;
  let listOnly = false;
  let keepCount = 5;

  for (const arg of args) {
    if (arg.startsWith('--title=')) {
      title = arg.split('=')[1].replace(/^["']|["']$/g, '');
    } else if (arg.startsWith('--year=') || arg.startsWith('-y=')) {
      year = parseInt(arg.split('=')[1], 10);
    } else if (arg.startsWith('--slug=')) {
      slug = arg.split('=')[1].replace(/^["']|["']$/g, '');
    } else if (arg.startsWith('--tmdb=') || arg.startsWith('--tmdbId=')) {
      tmdbId = parseInt(arg.split('=')[1], 10);
    } else if (arg.startsWith('--keep=')) {
      const parsed = parseInt(arg.split('=')[1], 10);
      if (!Number.isNaN(parsed) && parsed > 0) keepCount = parsed;
    } else if (arg === '--remove' || arg === '--unmark') {
      unmark = true;
    } else if (arg === '--list') {
      listOnly = true;
    } else if (!arg.startsWith('--') && !title) {
      title = arg;
    }
  }

  return { title, year, slug, tmdbId, unmark, listOnly, keepCount };
}

async function printCurrentInstagramList() {
  const active = await prisma.movie.findMany({
    where: { instagramPublishedAt: { not: null } },
    orderBy: { instagramPublishedAt: 'desc' },
    select: { title: true, year: true, slug: true, instagramPublishedAt: true }
  });

  console.log(`\n📱 Vitrine atual no /hub (${active.length} filme(s)):`);
  if (active.length === 0) {
    console.log('   (vazia)');
    return;
  }
  active.forEach((m, idx) => {
    const dateStr = m.instagramPublishedAt ? m.instagramPublishedAt.toISOString().slice(0, 16).replace('T', ' ') : '';
    console.log(`   ${idx + 1}. ${m.title} (${m.year || 'N/A'}) — /filme/${m.slug} [${dateStr}]`);
  });
}

async function main() {
  const { title, year, slug, tmdbId, unmark, listOnly, keepCount } = parseArgs();

  if (listOnly) {
    await printCurrentInstagramList();
    return;
  }

  if (!title && !slug && !tmdbId) {
    console.log(`
📸 Uso:
  npx ts-node src/scripts/markInstagramPost.ts --title="Nome do Filme" --year=2024
  npx ts-node src/scripts/markInstagramPost.ts --slug="nome-do-filme"
  npx ts-node src/scripts/markInstagramPost.ts --tmdbId=12345
  npx ts-node src/scripts/markInstagramPost.ts --list
  (--remove para remover a marcação | --keep=5 define quantos manter ativos, padrão 5)
`);
    process.exit(0);
  }

  let movie = null;

  if (tmdbId) {
    movie = await prisma.movie.findUnique({ where: { tmdbId } });
  } else if (slug) {
    movie = await prisma.movie.findUnique({ where: { slug } });
  } else if (title) {
    const matches = await prisma.movie.findMany({
      where: {
        title: { equals: title, mode: 'insensitive' },
        ...(year ? { year } : {})
      },
      select: { id: true, title: true, year: true, slug: true, tmdbId: true }
    });

    if (matches.length > 1) {
      console.error(`❌ Mais de um filme encontrado para "${title}". Especifique --year ou --tmdbId:`);
      matches.forEach(m => console.log(`   - ${m.title} (${m.year}) [tmdbId=${m.tmdbId}, slug=${m.slug}]`));
      process.exit(1);
    }
    movie = matches[0] || null;
  }

  if (!movie) {
    console.error('❌ Filme não encontrado no banco.');
    process.exit(1);
  }

  const updated = await prisma.movie.update({
    where: { id: movie.id },
    data: {
      instagramPublishedAt: unmark ? null : new Date()
    },
    select: {
      id: true,
      title: true,
      year: true,
      slug: true,
      instagramPublishedAt: true
    }
  });

  if (unmark) {
    console.log(`🧹 Marcação do Instagram removida: "${updated.title}" (${updated.year || 'N/A'})`);
    await printCurrentInstagramList();
  } else {
    console.log(`✅ Marcado como publicado no Instagram: "${updated.title}" (${updated.year || 'N/A'})`);
    console.log(`   🔗 Link premium: /filme/${updated.slug}`);
    console.log(`   🕒 Data: ${updated.instagramPublishedAt?.toISOString()}`);

    // Rotação automática: mantém apenas os top N (padrão 5) e limpa os mais antigos
    const allMarked = await prisma.movie.findMany({
      where: { instagramPublishedAt: { not: null } },
      orderBy: { instagramPublishedAt: 'desc' },
      select: { id: true, title: true, year: true }
    });

    const toRemove = allMarked.slice(keepCount);
    if (toRemove.length > 0) {
      await prisma.movie.updateMany({
        where: { id: { in: toRemove.map(m => m.id) } },
        data: { instagramPublishedAt: null }
      });
      toRemove.forEach(m => {
        console.log(`🗑️  Removido da vitrine (mais antigo): "${m.title}" (${m.year || 'N/A'})`);
      });
    }

    await printCurrentInstagramList();
  }
}

main()
  .catch(err => {
    console.error('❌ Erro ao atualizar marcação do Instagram:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
