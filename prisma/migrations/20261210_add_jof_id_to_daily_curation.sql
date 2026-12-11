-- Adiciona jofId na tabela DailyCuration para permitir rotação inteligente de filmes
ALTER TABLE "DailyCuration" ADD COLUMN IF NOT EXISTS "jofId" INTEGER;
CREATE INDEX IF NOT EXISTS "DailyCuration_jofId_idx" ON "DailyCuration"("jofId");
