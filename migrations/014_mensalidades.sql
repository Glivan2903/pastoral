-- Mensalidade: nova categoria de lançamento e controle de quem pagou cada mês.
ALTER TABLE lancamentos DROP CONSTRAINT lancamentos_categoria_check;
ALTER TABLE lancamentos ADD CONSTRAINT lancamentos_categoria_check
  CHECK (categoria IN ('mensalidade', 'oferta', 'doacao', 'evento', 'compras', 'manutencao', 'materiais', 'outros'));

-- Uma linha = a pessoa pagou aquele mês. Sem linha = não pagou.
CREATE TABLE mensalidades (
  usuario_id INTEGER NOT NULL REFERENCES usuarios (id) ON DELETE CASCADE,
  mes TEXT NOT NULL CHECK (mes ~ '^\d{4}-(0[1-9]|1[0-2])$'), -- AAAA-MM
  pago_em TEXT NOT NULL DEFAULT agora(),
  marcado_por INTEGER REFERENCES usuarios (id),
  PRIMARY KEY (usuario_id, mes)
);
CREATE INDEX idx_mensalidades_mes ON mensalidades (mes);

-- @down
DROP TABLE mensalidades;
UPDATE lancamentos SET categoria = 'outros' WHERE categoria = 'mensalidade';
ALTER TABLE lancamentos DROP CONSTRAINT lancamentos_categoria_check;
ALTER TABLE lancamentos ADD CONSTRAINT lancamentos_categoria_check
  CHECK (categoria IN ('oferta', 'doacao', 'evento', 'compras', 'manutencao', 'materiais', 'outros'));
