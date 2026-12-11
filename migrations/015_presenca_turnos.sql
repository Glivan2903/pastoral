-- Frequência por turno: uma linha = a pessoa esteve naquele turno do dia. Sem linha = não esteve.
CREATE TABLE presencas_turno (
  usuario_id INTEGER NOT NULL REFERENCES usuarios (id) ON DELETE CASCADE,
  data TEXT NOT NULL,                  -- AAAA-MM-DD
  turno TEXT NOT NULL CHECK (turno IN ('manha', 'tarde', 'noite')),
  marcado_por INTEGER REFERENCES usuarios (id),
  marcado_em TEXT NOT NULL DEFAULT agora(),
  PRIMARY KEY (usuario_id, data, turno)
);
CREATE INDEX idx_presencas_turno_data ON presencas_turno (data);

-- @down
DROP TABLE presencas_turno;
