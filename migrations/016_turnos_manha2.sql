-- Turnos passam a ser Manhã 1 (manha), Manhã 2 (manha2) e Noite. Não existe mais Tarde:
-- o que tiver sido marcado como Tarde vira Manhã 2, para não perder registro.
ALTER TABLE presencas_turno DROP CONSTRAINT presencas_turno_turno_check;
UPDATE presencas_turno SET turno = 'manha2' WHERE turno = 'tarde';
ALTER TABLE presencas_turno ADD CONSTRAINT presencas_turno_turno_check CHECK (turno IN ('manha', 'manha2', 'noite'));

-- @down
ALTER TABLE presencas_turno DROP CONSTRAINT presencas_turno_turno_check;
UPDATE presencas_turno SET turno = 'tarde' WHERE turno = 'manha2';
ALTER TABLE presencas_turno ADD CONSTRAINT presencas_turno_turno_check CHECK (turno IN ('manha', 'tarde', 'noite'));
