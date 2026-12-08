-- Adiciona coluna e índice para rastrear os últimos filmes publicados no Instagram
ALTER TABLE "Movie" ADD COLUMN IF NOT EXISTS "instagramPublishedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "Movie_instagramPublishedAt_idx" ON "Movie"("instagramPublishedAt");
