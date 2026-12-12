const express = require('express');
const { db } = require('../db');
const { auditar } = require('../auth');
const { ErroValidacao, normalizarData, hojeISO, formatarTelefone } = require('../util');
const { analisar } = require('../analise');
const { gerarPdfTabela, enviarPdf, VERDE, CINZA } = require('../pdf');

const r = express.Router(); // montado com exigirLogin + exigirCoordenacao
const TIPOS = ['reuniao', 'missa', 'escala', 'evento'];
const SITUACOES = ['presente', 'ausente', 'justificado'];

function paramsChamada(src) {
  const data = normalizarData(src.data, 'Data do encontro') || hojeISO();
  const tipo = src.tipo || 'reuniao';
  if (!TIPOS.includes(tipo)) throw new ErroValidacao('Tipo de encontro inválido.');
  return { data, tipo };
}

r.get('/chamada', async (req, res) => {
  const { data, tipo } = paramsChamada(req.query);
  const encontro = await db.prepare('SELECT * FROM encontros WHERE data = ? AND tipo = ?').get(data, tipo) || null;
  const membros = await db
    .prepare(
      `SELECT u.id, u.nome, u.telefone, p.situacao, p.observacao FROM usuarios u
       LEFT JOIN presencas p ON p.usuario_id = u.id AND p.encontro_id = ?
       WHERE u.ativo = 1 AND u.superadmin = 0 ORDER BY u.nome COLLATE NOCASE`
    )
    .all(encontro ? encontro.id : -1);
  res.json({ data, tipo, encontro, membros });
});

r.post('/chamada', async (req, res) => {
  const { data, tipo } = paramsChamada(req.body);
  const registros = Array.isArray(req.body.registros) ? req.body.registros : [];
  for (const g of registros) {
    if (g.situacao !== null && !SITUACOES.includes(g.situacao)) throw new ErroValidacao('Situação de presença inválida.');
  }
  const titulo = String(req.body.titulo || '').trim().slice(0, 120) || null;
  const contaAlerta = req.body.conta_alerta === false || req.body.conta_alerta === 0 ? 0 : 1;

  const salvar = db.transaction(async () => {
    await db.prepare(
      `INSERT INTO encontros (data, tipo, titulo, conta_alerta) VALUES (?, ?, ?, ?)
       ON CONFLICT (data, tipo) DO UPDATE SET titulo = excluded.titulo, conta_alerta = excluded.conta_alerta`
    ).run(data, tipo, titulo, contaAlerta);
    const { id: encontroId } = await db.prepare('SELECT id FROM encontros WHERE data = ? AND tipo = ?').get(data, tipo);
    // Em lote: poucas idas ao banco, mesmo com a lista inteira de membros.
    const ids = [...new Set(registros.map((g) => Number(g.usuario_id)))];
    if (ids.some((i) => !Number.isInteger(i))) throw new ErroValidacao('Membro inexistente na chamada.');
    const existentes = ids.length ? await db.prepare('SELECT id FROM usuarios WHERE id = ANY(?::int[])').all(ids) : [];
    if (existentes.length !== ids.length) throw new ErroValidacao('Membro inexistente na chamada.');
    const apagar = registros.filter((g) => g.situacao === null).map((g) => Number(g.usuario_id));
    const gravar = registros.filter((g) => g.situacao !== null);
    if (apagar.length) await db.prepare('DELETE FROM presencas WHERE encontro_id = ? AND usuario_id = ANY(?::int[])').run(encontroId, apagar);
    if (gravar.length) {
      const params = [encontroId, req.usuario.id];
      const valores = gravar.map((g) => {
        params.push(Number(g.usuario_id), g.situacao, String(g.observacao || '').trim().slice(0, 300) || null);
        return `($1, $${params.length - 2}, $${params.length - 1}, $${params.length}, $2)`;
      });
      await db.pool.query(
        `INSERT INTO presencas (encontro_id, usuario_id, situacao, observacao, registrado_por) VALUES ${valores.join(', ')}
         ON CONFLICT (encontro_id, usuario_id) DO UPDATE SET situacao = excluded.situacao, observacao = excluded.observacao,
           registrado_por = excluded.registrado_por, atualizado_em = agora()`,
        params
      );
    }
    const gravados = gravar.length;
    return { encontroId, gravados };
  });
  const { encontroId, gravados } = await salvar();
  await auditar(req, 'salvar_chamada', 'encontro', encontroId, { data, tipo, gravados });
  res.json({ ok: true, encontro_id: encontroId, gravados });
});

r.get('/analise', async (req, res) => {
  res.json(await analisar(normalizarData(req.query.de) || undefined, normalizarData(req.query.ate) || undefined));
});

r.get('/encontros', async (req, res) => {
  res.json(
    await db
      .prepare(
        `SELECT e.*, COALESCE(SUM((p.situacao = 'presente')::int), 0) AS presentes, COALESCE(SUM((p.situacao = 'ausente')::int), 0) AS ausentes,
           COALESCE(SUM((p.situacao = 'justificado')::int), 0) AS justificados
         FROM encontros e LEFT JOIN presencas p ON p.encontro_id = e.id
         GROUP BY e.id ORDER BY e.data DESC, e.id DESC LIMIT 100`
      )
      .all()
  );
});

r.put('/limite', async (req, res) => {
  const limite = Number(req.body.limite_faltas);
  if (!Number.isInteger(limite) || limite < 1 || limite > 99) throw new ErroValidacao('O limite precisa ser um número entre 1 e 99.');
  const criterio = req.body.criterio_alerta === 'consecutivas' ? 'consecutivas' : 'acumuladas';
  const up = db.prepare(
    `INSERT INTO configuracoes (chave, valor) VALUES (?, ?) ON CONFLICT (chave) DO UPDATE SET valor = excluded.valor, atualizado_em = datetime('now')`
  );
  await db.transaction(async () => {
    await up.run('limite_faltas', String(limite));
    await up.run('criterio_alerta', criterio);
  })();
  await auditar(req, 'alterar_limite', 'configuracao', null, { limite, criterio });
  res.json({ limite_faltas: limite, criterio_alerta: criterio });
});

// Relatório CSV por período (abre direto no Excel: separador ";" e BOM).
r.get('/relatorio.csv', async (req, res) => {
  const de = normalizarData(req.query.de) || '0000-01-01';
  const ate = normalizarData(req.query.ate) || '9999-12-31';
  const a = await analisar(de, ate);
  const linhas = [['Nome', 'Telefone', 'Presenças', 'Faltas', 'Justificadas', '% presença', 'Em alerta']];
  for (const m of a.membros) {
    linhas.push([m.nome, formatarTelefone(m.telefone), m.presencas, m.faltas, m.justificadas, m.percentual_presenca ?? '', m.em_alerta ? 'Sim' : 'Não']);
  }
  const csv = linhas.map((l) => l.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="frequencia.csv"');
  res.send('﻿' + csv);
});

/* ---------- turnos: manhã 1, manhã 2 e noite ---------- */
const TURNOS = ['manha', 'manha2', 'noite'];
const ROTULO_TURNO = { manha: 'Manhã 1', manha2: 'Manhã 2', noite: 'Noite' };
const contarTurnos = (lista) => Object.fromEntries(TURNOS.map((t) => [t, lista.filter((m) => m.turno === t).length]));

r.get('/turnos', async (req, res) => {
  const data = normalizarData(req.query.data) || hojeISO();
  const pessoas = await db.prepare(
    `SELECT id, nome, ativo FROM usuarios
      WHERE superadmin = 0 AND (ativo = 1 OR id IN (SELECT usuario_id FROM presencas_turno WHERE data = ?))
      ORDER BY nome COLLATE NOCASE`
  ).all(data);
  const marcas = await db.prepare('SELECT usuario_id, turno FROM presencas_turno WHERE data = ?').all(data);
  const lista = pessoas.map((p) => ({ ...p, turnos: TURNOS.filter((t) => marcas.some((m) => m.usuario_id === p.id && m.turno === t)) }));
  const totais = contarTurnos(marcas);
  res.json({ data, turnos: ROTULO_TURNO, pessoas: lista, totais });
});

r.put('/turnos/:usuarioId', async (req, res) => {
  const data = normalizarData(req.body.data);
  if (!data) throw new ErroValidacao('Informe a data.');
  if (!TURNOS.includes(req.body.turno)) throw new ErroValidacao('Turno inválido.');
  const u = await db.prepare('SELECT id FROM usuarios WHERE id = ? AND superadmin = 0').get(req.params.usuarioId);
  if (!u) throw new ErroValidacao('Membro não encontrado.', 404);
  const presente = req.body.presente === true || req.body.presente === 1 || req.body.presente === 'true';
  if (presente) {
    await db.prepare('INSERT OR IGNORE INTO presencas_turno (usuario_id, data, turno, marcado_por) VALUES (?, ?, ?, ?)').run(u.id, data, req.body.turno, req.usuario.id);
  } else {
    await db.prepare('DELETE FROM presencas_turno WHERE usuario_id = ? AND data = ? AND turno = ?').run(u.id, data, req.body.turno);
  }
  await auditar(req, presente ? 'marcar_turno' : 'desmarcar_turno', 'presenca_turno', u.id, { data, turno: req.body.turno });
  res.json({ ok: true, usuario_id: u.id, data, turno: req.body.turno, presente });
});

async function relatorioTurnos(q) {
  const de = normalizarData(q.de, 'Data inicial');
  const ate = normalizarData(q.ate, 'Data final');
  if (!de || !ate) throw new ErroValidacao('Informe o período.');
  if (de > ate) throw new ErroValidacao('A data inicial precisa ser antes da final.');
  const turno = q.turno || '';
  if (turno && !TURNOS.includes(turno)) throw new ErroValidacao('Turno inválido.');
  const usuario = q.usuario ? Number(q.usuario) : null;
  if (q.usuario && !Number.isInteger(usuario)) throw new ErroValidacao('Usuário inválido.');

  const filtros = ['p.data BETWEEN ? AND ?', 'u.superadmin = 0'];
  const params = [de, ate];
  if (turno) { filtros.push('p.turno = ?'); params.push(turno); }
  if (usuario) { filtros.push('p.usuario_id = ?'); params.push(usuario); }
  const marcas = await db.prepare(
    `SELECT p.usuario_id, u.nome, p.data, p.turno FROM presencas_turno p JOIN usuarios u ON u.id = p.usuario_id
      WHERE ${filtros.join(' AND ')} ORDER BY p.data DESC, u.nome COLLATE NOCASE`
  ).all(...params);

  // Quem aparece no resumo: o usuário escolhido, ou todos os ativos mais quem teve presença no período.
  const pessoas = usuario
    ? await db.prepare('SELECT id, nome, ativo FROM usuarios WHERE id = ? AND superadmin = 0').all(usuario)
    : await db.prepare(
      `SELECT id, nome, ativo FROM usuarios WHERE superadmin = 0
         AND (ativo = 1 OR id IN (SELECT usuario_id FROM presencas_turno WHERE data BETWEEN ? AND ?)) ORDER BY nome COLLATE NOCASE`
    ).all(de, ate);
  const resumo = pessoas.map((p) => {
    const dele = marcas.filter((m) => m.usuario_id === p.id);
    return { id: p.id, nome: p.nome, ativo: p.ativo, ...contarTurnos(dele), total: dele.length, dias: new Set(dele.map((m) => m.data)).size };
  });

  // Detalhe por dia e pessoa: quais turnos ela esteve.
  const chave = new Map();
  for (const m of marcas) {
    const k = `${m.data}|${m.usuario_id}`;
    if (!chave.has(k)) chave.set(k, { data: m.data, usuario_id: m.usuario_id, nome: m.nome, turnos: [] });
    chave.get(k).turnos.push(m.turno);
  }
  const detalhes = [...chave.values()].map((d) => ({ ...d, turnos: TURNOS.filter((t) => d.turnos.includes(t)) }));

  return {
    de, ate, turno, usuario, turnos: ROTULO_TURNO, pessoas: resumo, detalhes,
    totais: { ...contarTurnos(marcas), total: marcas.length },
  };
}

r.get('/turnos/relatorio', async (req, res) => res.json(await relatorioTurnos(req.query)));

r.get('/turnos/relatorio.csv', async (req, res) => {
  const rel = await relatorioTurnos(req.query);
  const br = (d) => d.split('-').reverse().join('/');
  const linhas = [['Data', 'Nome', ...TURNOS.map((t) => ROTULO_TURNO[t])]];
  for (const d of [...rel.detalhes].reverse()) linhas.push([br(d.data), d.nome, ...TURNOS.map((t) => (d.turnos.includes(t) ? 'Presente' : ''))]);
  linhas.push([], ['Resumo do período', `${br(rel.de)} a ${br(rel.ate)}`], ['Nome', ...TURNOS.map((t) => ROTULO_TURNO[t]), 'Total', 'Dias']);
  for (const p of rel.pessoas) linhas.push([p.nome, ...TURNOS.map((t) => p[t]), p.total, p.dias]);
  const csv = linhas.map((l) => l.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="turnos-${rel.de}-a-${rel.ate}.csv"`);
  res.send('﻿' + csv);
});

r.get('/turnos/relatorio.pdf', async (req, res) => {
  const rel = await relatorioTurnos(req.query);
  const br = (d) => d.split('-').reverse().join('/');
  const cols = rel.turno ? [rel.turno] : TURNOS;
  const filtros = [`Período: ${br(rel.de)} a ${br(rel.ate)}`];
  if (rel.turno) filtros.push(`Turno: ${ROTULO_TURNO[rel.turno]}`);
  if (rel.usuario && rel.pessoas[0]) filtros.push(`Usuário: ${rel.pessoas[0].nome}`);
  const pdf = gerarPdfTabela({
    titulo: 'Relatório de frequência por turno',
    linhasTopo: [filtros.join('  ·  '), `Presenças: ${cols.map((t) => `${ROTULO_TURNO[t]}: ${rel.totais[t]}`).join('  ·  ')}  ·  Total: ${rel.totais.total}`],
    colunas: [{ titulo: 'Nome', largura: 260 }, ...cols.map((t) => ({ titulo: ROTULO_TURNO[t], alinhar: 'centro' })), { titulo: 'Total', alinhar: 'centro' }, { titulo: 'Dias', alinhar: 'centro' }],
    linhas: rel.pessoas.map((p) => [
      `${p.nome}${p.ativo ? '' : ' (inativo)'}`,
      ...cols.map((t) => ({ texto: String(p[t]), cor: p[t] ? VERDE : CINZA, negrito: !!p[t] })),
      { texto: String(p.total), negrito: true }, String(p.dias),
    ]),
    rodape: `Pastoral do Acolhimento  ·  gerado em ${br(hojeISO())}`,
  });
  enviarPdf(res, `turnos-${rel.de}-a-${rel.ate}.pdf`, pdf);
});

module.exports = r;
