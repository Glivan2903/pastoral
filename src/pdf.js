// Gerador de PDF mínimo, sem dependências: relatório em tabela, A4 deitado, com quebra de página.
// Usa as fontes padrão Helvetica (WinAnsi), então aceita acentos do português; símbolos fora do Latin-1 viram "?".
const LARGURA = 842, ALTURA = 595, MARGEM = 36;
const LINHA = 17, CORPO = 9;

const VERDE = [0.09, 0.48, 0.29], VERMELHO = [0.78, 0.2, 0.18], CINZA = [0.4, 0.43, 0.5], AZUL = [0.11, 0.22, 0.4];

const latin1 = (s) => String(s ?? '').replace(/[^\x00-\xff]/g, '?');
const esc = (s) => latin1(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
// Largura aproximada da Helvetica (média por caractere), suficiente para cortar textos longos.
const larguraTexto = (s, tam, negrito) => latin1(s).length * tam * (negrito ? 0.58 : 0.53);
function caber(s, largura, tam, negrito) {
  let t = latin1(s);
  if (larguraTexto(t, tam, negrito) <= largura) return t;
  while (t.length > 1 && larguraTexto(`${t}...`, tam, negrito) > largura) t = t.slice(0, -1);
  return `${t}...`;
}
const cor = (c) => `${c.map((x) => x.toFixed(3)).join(' ')}`;

/**
 * @param {object} o
 * @param {string} o.titulo
 * @param {string[]} [o.linhasTopo]   linhas de texto abaixo do título (período, filtros, totais)
 * @param {{titulo: string, largura?: number, alinhar?: 'esq'|'centro'|'dir'}[]} o.colunas  largura em pontos; sem largura divide o resto
 * @param {(string|{texto: string, cor?: number[], negrito?: boolean})[][]} o.linhas
 * @param {string} [o.rodape]
 */
function gerarPdfTabela({ titulo, linhasTopo = [], colunas, linhas, rodape = '' }) {
  const util = LARGURA - MARGEM * 2;
  const fixas = colunas.reduce((s, c) => s + (c.largura || 0), 0);
  const livres = colunas.filter((c) => !c.largura).length;
  const larguras = colunas.map((c) => c.largura || Math.max(14, (util - fixas) / (livres || 1)));
  const xs = larguras.reduce((acc, w, i) => (acc.push(i ? acc[i - 1] + larguras[i - 1] : MARGEM), acc), []);
  const tamCab = larguras.some((w) => w < 24) ? 6 : larguras.some((w) => w < 30) ? 7 : 8;

  const paginas = [];
  let ops = null, y = 0, pagina = 0;
  const texto = (t, x, yy, tam, negrito, c = [0, 0, 0]) => ops.push(`BT ${cor(c)} rg /${negrito ? 'F2' : 'F1'} ${tam} Tf ${x.toFixed(1)} ${yy.toFixed(1)} Td (${esc(t)}) Tj ET`);
  const celula = (valor, i, yy, tam, negritoPadrao, cortar = true) => {
    const v = typeof valor === 'object' && valor !== null ? valor : { texto: valor };
    const negrito = v.negrito ?? negritoPadrao;
    const w = larguras[i] - 6;
    const t = cortar ? caber(v.texto, w, tam, negrito) : latin1(v.texto);
    const tw = larguraTexto(t, tam, negrito);
    const al = colunas[i].alinhar || 'esq';
    const x = al === 'centro' ? xs[i] + (larguras[i] - tw) / 2 : al === 'dir' ? xs[i] + larguras[i] - 3 - tw : xs[i] + 3;
    texto(t, x, yy, tam, negrito, v.cor || [0.1, 0.1, 0.12]);
  };
  const cabecalhoTabela = () => {
    ops.push(`${cor([0.91, 0.93, 0.97])} rg ${MARGEM} ${(y - 5).toFixed(1)} ${util} ${LINHA} re f`);
    colunas.forEach((c, i) => celula({ texto: c.titulo, cor: AZUL }, i, y, tamCab, true, i === 0)); // título de coluna não leva "..." 
    y -= LINHA;
  };
  const novaPagina = () => {
    ops = []; pagina++; paginas.push(ops);
    y = ALTURA - MARGEM - 6;
    texto(titulo, MARGEM, y, 15, true, AZUL); y -= 20;
    if (pagina === 1) for (const l of linhasTopo) { texto(l, MARGEM, y, 9.5, false, CINZA); y -= 13; }
    else { texto('(continuação)', MARGEM, y, 9, false, CINZA); y -= 13; }
    y -= 8;
    cabecalhoTabela();
  };

  novaPagina();
  if (!linhas.length) { texto('Nenhum registro neste filtro.', MARGEM, y, CORPO, false, CINZA); }
  linhas.forEach((linha, n) => {
    if (y < MARGEM + 24) novaPagina();
    if (n % 2) ops.push(`${cor([0.97, 0.975, 0.985])} rg ${MARGEM} ${(y - 5).toFixed(1)} ${util} ${LINHA} re f`);
    linha.forEach((v, i) => celula(v, i, y, CORPO, i === 0));
    y -= LINHA;
  });
  paginas.forEach((p, i) => {
    ops = p;
    const marca = `${rodape ? `${rodape}  ·  ` : ''}Página ${i + 1} de ${paginas.length}`;
    texto(marca, MARGEM, MARGEM - 14, 8, false, CINZA);
  });

  // Monta o arquivo: catálogo, árvore de páginas, duas fontes e um par (página, conteúdo) por página.
  const objs = [];
  const add = (s) => { objs.push(s); return objs.length; };
  const catalogo = add(''); const raiz = add('');
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids = [];
  for (const p of paginas) {
    const corpo = p.join('\n');
    const conteudo = add(`<< /Length ${Buffer.byteLength(corpo, 'latin1')} >>\nstream\n${corpo}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${raiz} 0 R /MediaBox [0 0 ${LARGURA} ${ALTURA}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${conteudo} 0 R >>`));
  }
  objs[catalogo - 1] = `<< /Type /Catalog /Pages ${raiz} 0 R >>`;
  objs[raiz - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogo} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function enviarPdf(res, nome, buffer) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${nome}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(buffer);
}

module.exports = { gerarPdfTabela, enviarPdf, VERDE, VERMELHO, CINZA };
