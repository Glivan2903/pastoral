const express = require('express');
const { db } = require('../db');
const { auditar } = require('../auth');
const { ErroValidacao, normalizarData, parseValor, hojeISO } = require('../util');
const { gerarPdfTabela, enviarPdf, VERDE, VERMELHO } = require('../pdf');

const r = express.Router(); // montado com exigirLogin + exigirCoordenacao
const CATEGORIAS = ['mensalidade', 'oferta', 'doacao', 'evento', 'compras', 'manutencao', 'materiais', 'outros'];
const ROTULOS = { mensalidade: 'Mensalidade', oferta: 'Ofertas', doacao: 'Doações', evento: 'Eventos e festas', compras: 'Compras', manutencao: 'Manutenção', materiais: 'Materiais', outros: 'Outros' };

function mesParam(v) {
  const m = String(v || hojeISO().slice(0, 7));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new ErroValidacao('Mês inválido.');
  return m;
}

async function somar(where, params) {
  const linhas = await db.prepare(`SELECT tipo, COALESCE(SUM(valor_centavos), 0) AS total FROM lancamentos ${where} GROUP BY tipo`).all(...params);
  const entradas = linhas.find((l) => l.tipo === 'entrada')?.total ?? 0;
  const saidas = linhas.find((l) => l.tipo === 'saida')?.total ?? 0;
  return { entradas, saidas, saldo: entradas - saidas };
}

function campos(b) {
  if (!['entrada', 'saida'].includes(b.tipo)) throw new ErroValidacao('Escolha entrada ou saída.');
  const categoria = b.categoria || 'outros';
  if (!CATEGORIAS.includes(categoria)) throw new ErroValidacao('Categoria inválida.');
  const descricao = String(b.descricao || '').trim();
  if (!descricao) throw new ErroValidacao('Informe a descrição.');
  const data = normalizarData(b.data, 'Data');
  if (!data) throw new ErroValidacao('Informe a data.');
  return {
    tipo: b.tipo, categoria, descricao: descricao.slice(0, 150), data,
    valor_centavos: parseValor(b.valor), observacao: String(b.observacao || '').trim().slice(0, 300) || null,
  };
}

r.get('/', async (req, res) => {
  const mes = mesParam(req.query.mes);
  const filtros = ['substr(data, 1, 7) = ?'];
  const params = [mes];
  if (['entrada', 'saida'].includes(req.query.tipo)) { filtros.push('tipo = ?'); params.push(req.query.tipo); }
  if (CATEGORIAS.includes(req.query.categoria)) { filtros.push('categoria = ?'); params.push(req.query.categoria); }
  if (req.query.q) { filtros.push('descricao LIKE ?'); params.push(`%${req.query.q}%`); }

  const lancamentos = await db.prepare(`SELECT * FROM lancamentos WHERE ${filtros.join(' AND ')} ORDER BY data DESC, id DESC`).all(...params);

  // série dos 6 meses que terminam no mês escolhido
  const [a, m] = mes.split('-').map(Number);
  const meses = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(a, m - 1 - i, 1));
    meses.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const linhas = await db
    .prepare(`SELECT substr(data, 1, 7) AS mes, tipo, SUM(valor_centavos) AS total FROM lancamentos WHERE substr(data, 1, 7) BETWEEN ? AND ? GROUP BY 1, 2`)
    .all(meses[0], meses[5]);
  const serie = meses.map((x) => ({
    mes: x,
    entradas: linhas.find((l) => l.mes === x && l.tipo === 'entrada')?.total ?? 0,
    saidas: linhas.find((l) => l.mes === x && l.tipo === 'saida')?.total ?? 0,
  }));

  const porCategoria = (await db
    .prepare(`SELECT categoria, tipo, SUM(valor_centavos) AS total FROM lancamentos WHERE substr(data, 1, 7) = ? GROUP BY categoria, tipo ORDER BY total DESC`)
    .all(mes))
    .map((c) => ({ ...c, rotulo: ROTULOS[c.categoria] }));

  res.json({
    mes,
    resumo: await somar('WHERE substr(data, 1, 7) = ?', [mes]),
    saldo_caixa: (await somar('', [])).saldo,
    serie,
    por_categoria: porCategoria,
    categorias: ROTULOS,
    lancamentos,
  });
});

r.post('/', async (req, res) => {
  const c = campos(req.body);
  const info = await db
    .prepare(`INSERT INTO lancamentos (tipo, categoria, descricao, valor_centavos, data, observacao, criado_por) VALUES (@tipo, @categoria, @descricao, @valor_centavos, @data, @observacao, @por)`)
    .run({ ...c, por: req.usuario.id });
  await auditar(req, 'criar', 'lancamento', info.lastInsertRowid, { tipo: c.tipo, valor_centavos: c.valor_centavos });
  res.status(201).json(await db.prepare('SELECT * FROM lancamentos WHERE id = ?').get(info.lastInsertRowid));
});

/* ---------- mensalidades: quem pagou cada mês ---------- */
function listaMeses(de, ate) {
  const meses = [];
  let [a, m] = de.split('-').map(Number);
  while (true) {
    const x = `${a}-${String(m).padStart(2, '0')}`;
    meses.push(x);
    if (x === ate) return meses;
    if (++m > 12) { m = 1; a++; }
  }
}

// Membros ativos (sem o administrador mestre) e quem já tem pagamento no período, mesmo se inativado depois.
async function pessoasDoPeriodo(de, ate) {
  return db.prepare(
    `SELECT id, nome, ativo FROM usuarios
      WHERE superadmin = 0 AND (ativo = 1 OR id IN (SELECT usuario_id FROM mensalidades WHERE mes BETWEEN ? AND ?))
      ORDER BY nome COLLATE NOCASE`
  ).all(de, ate);
}

async function relatorioMensalidades(de, ate) {
  if (de > ate) throw new ErroValidacao('O mês inicial precisa ser antes do final.');
  const meses = listaMeses(de, ate);
  if (meses.length > 36) throw new ErroValidacao('Escolha um período de até 36 meses.');
  const pessoas = await pessoasDoPeriodo(de, ate);
  const pagos = await db.prepare('SELECT usuario_id, mes, pago_em FROM mensalidades WHERE mes BETWEEN ? AND ?').all(de, ate);
  const porPessoa = new Map();
  for (const p of pagos) {
    if (!porPessoa.has(p.usuario_id)) porPessoa.set(p.usuario_id, {});
    porPessoa.get(p.usuario_id)[p.mes] = p.pago_em;
  }
  const linhas = pessoas.map((p) => {
    const dele = porPessoa.get(p.id) || {};
    const pagosMeses = meses.filter((m) => dele[m]);
    return { id: p.id, nome: p.nome, ativo: p.ativo, pagos: pagosMeses, pendentes: meses.filter((m) => !dele[m]), em_dia: pagosMeses.length === meses.length };
  });
  return {
    de, ate, meses, pessoas: linhas,
    resumo: { pessoas: linhas.length, em_dia: linhas.filter((l) => l.em_dia).length, com_pendencia: linhas.filter((l) => !l.em_dia).length },
  };
}

r.get('/mensalidades', async (req, res) => {
  const mes = mesParam(req.query.mes);
  const pessoas = await pessoasDoPeriodo(mes, mes);
  const pagos = await db.prepare('SELECT usuario_id, pago_em FROM mensalidades WHERE mes = ?').all(mes);
  const mapa = new Map(pagos.map((p) => [p.usuario_id, p.pago_em]));
  const lista = pessoas.map((p) => ({ id: p.id, nome: p.nome, ativo: p.ativo, pago: mapa.has(p.id), pago_em: mapa.get(p.id) || null }));
  res.json({ mes, pessoas: lista, resumo: { total: lista.length, pagos: lista.filter((p) => p.pago).length } });
});

r.put('/mensalidades/:usuarioId', async (req, res) => {
  const mes = mesParam(req.body.mes);
  const u = await db.prepare('SELECT id, nome FROM usuarios WHERE id = ? AND superadmin = 0').get(req.params.usuarioId);
  if (!u) throw new ErroValidacao('Membro não encontrado.', 404);
  const pago = req.body.pago === true || req.body.pago === 1 || req.body.pago === 'true';
  if (pago) {
    await db.prepare('INSERT OR IGNORE INTO mensalidades (usuario_id, mes, marcado_por) VALUES (?, ?, ?)').run(u.id, mes, req.usuario.id);
  } else {
    await db.prepare('DELETE FROM mensalidades WHERE usuario_id = ? AND mes = ?').run(u.id, mes);
  }
  await auditar(req, pago ? 'marcar_pago' : 'desmarcar_pago', 'mensalidade', u.id, { mes });
  res.json({ ok: true, usuario_id: u.id, mes, pago });
});

r.get('/mensalidades/relatorio', async (req, res) => {
  res.json(await relatorioMensalidades(mesParam(req.query.de), mesParam(req.query.ate)));
});

r.get('/mensalidades/relatorio.csv', async (req, res) => {
  const rel = await relatorioMensalidades(mesParam(req.query.de), mesParam(req.query.ate));
  const nomeMes = (m) => m.split('-').reverse().join('/');
  const linhas = [['Nome', ...rel.meses.map(nomeMes), 'Meses pagos', 'Situação']];
  for (const p of rel.pessoas) {
    linhas.push([p.nome, ...rel.meses.map((m) => (p.pagos.includes(m) ? 'Pago' : 'Não pago')), `${p.pagos.length}/${rel.meses.length}`, p.em_dia ? 'Em dia' : 'Com pendência']);
  }
  const csv = linhas.map((l) => l.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="mensalidades-${rel.de}-a-${rel.ate}.csv"`);
  res.send('﻿' + csv);
});

const MESES_PDF = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const mesExtenso = (m) => `${['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'][+m.slice(5) - 1]} de ${m.slice(0, 4)}`;

r.get('/mensalidades/relatorio.pdf', async (req, res) => {
  const rel = await relatorioMensalidades(mesParam(req.query.de), mesParam(req.query.ate));
  const ver = req.query.ver;
  const pessoas = rel.pessoas.filter((p) => ver === 'em_dia' ? p.em_dia : ver === 'pendentes' ? !p.em_dia : true);
  const curto = rel.meses.length > 12; // muitos meses: célula só com S/N
  const pdf = gerarPdfTabela({
    titulo: 'Relatório de mensalidades',
    linhasTopo: [
      `Período: ${mesExtenso(rel.de)} a ${mesExtenso(rel.ate)}${ver === 'em_dia' ? '  ·  Só quem está em dia' : ver === 'pendentes' ? '  ·  Só quem tem pendência' : ''}`,
      `Pessoas: ${rel.resumo.pessoas}  ·  Em dia: ${rel.resumo.em_dia}  ·  Com pendência: ${rel.resumo.com_pendencia}${curto ? '  ·  S = pago, N = não pago' : ''}`,
    ],
    colunas: [
      { titulo: 'Nome', largura: curto ? 140 : 170 },
      ...rel.meses.map((m) => ({ titulo: curto ? `${+m.slice(5)}/${m.slice(2, 4)}` : `${MESES_PDF[+m.slice(5) - 1]}/${m.slice(2, 4)}`, alinhar: 'centro' })),
      { titulo: 'Pagos', largura: 42, alinhar: 'centro' },
      { titulo: 'Situação', largura: 78 },
    ],
    linhas: pessoas.map((p) => [
      `${p.nome}${p.ativo ? '' : ' (inativo)'}`,
      ...rel.meses.map((m) => (p.pagos.includes(m) ? { texto: curto ? 'S' : 'Pago', cor: VERDE, negrito: true } : { texto: curto ? 'N' : 'Não', cor: VERMELHO })),
      `${p.pagos.length}/${rel.meses.length}`,
      p.em_dia ? { texto: 'Em dia', cor: VERDE, negrito: true } : { texto: `Deve ${p.pendentes.length} ${p.pendentes.length === 1 ? 'mês' : 'meses'}`, cor: VERMELHO, negrito: true },
    ]),
    rodape: `Pastoral do Acolhimento  ·  gerado em ${hojeISO().split('-').reverse().join('/')}`,
  });
  enviarPdf(res, `mensalidades-${rel.de}-a-${rel.ate}.pdf`, pdf);
});

r.put('/:id', async (req, res) => {
  const atual = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').get(req.params.id);
  if (!atual) throw new ErroValidacao('Lançamento não encontrado.', 404);
  const c = campos(req.body);
  await db.prepare(
    `UPDATE lancamentos SET tipo = @tipo, categoria = @categoria, descricao = @descricao, valor_centavos = @valor_centavos,
       data = @data, observacao = @observacao, atualizado_em = datetime('now') WHERE id = @id`
  ).run({ ...c, id: atual.id });
  await auditar(req, 'editar', 'lancamento', atual.id, { antes: atual.valor_centavos, depois: c.valor_centavos });
  res.json(await db.prepare('SELECT * FROM lancamentos WHERE id = ?').get(atual.id));
});

r.delete('/:id', async (req, res) => {
  const l = await db.prepare('SELECT * FROM lancamentos WHERE id = ?').get(req.params.id);
  if (!l) throw new ErroValidacao('Lançamento não encontrado.', 404);
  await db.prepare('DELETE FROM lancamentos WHERE id = ?').run(l.id);
  await auditar(req, 'excluir', 'lancamento', l.id, { descricao: l.descricao, valor_centavos: l.valor_centavos });
  res.json({ ok: true });
});

r.get('/relatorio.csv', async (req, res) => {
  const mes = mesParam(req.query.mes);
  const linhas = [['Data', 'Tipo', 'Categoria', 'Descrição', 'Valor (R$)', 'Observação']];
  for (const l of await db.prepare('SELECT * FROM lancamentos WHERE substr(data, 1, 7) = ? ORDER BY data, id').all(mes)) {
    linhas.push([l.data.split('-').reverse().join('/'), l.tipo === 'entrada' ? 'Entrada' : 'Saída', ROTULOS[l.categoria], l.descricao,
      ((l.tipo === 'saida' ? -1 : 1) * l.valor_centavos / 100).toFixed(2).replace('.', ','), l.observacao || '']);
  }
  const csv = linhas.map((l) => l.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="financeiro-${mes}.csv"`);
  res.send('﻿' + csv);
});

module.exports = r;
