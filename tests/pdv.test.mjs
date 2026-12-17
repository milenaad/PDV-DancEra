// Testes do PDV: abrem o app num navegador e repetem os fluxos que mais importam (venda, desconto, parcelas, QR, pedidos do site).
// Usam só dados inventados. Nunca coloque aqui dados reais da loja (o repositório é público).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const raiz = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tipos = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };
const servidor = http.createServer((req, res) => {
  const f = path.join(raiz, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/$/, '/index.html'));
  if (!f.startsWith(raiz) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': tipos[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
});
await new Promise(ok => servidor.listen(0, ok));
const URL_APP = 'http://localhost:' + servidor.address().port + '/index.html';
const navegador = await chromium.launch();
test.after(async () => { await navegador.close(); servidor.close(); });

const id = (() => { let n = 0; return p => p + (++n); })();
const v = (p, label, sku, o = {}) => ({ id: id('v'), label, sku, price: 0, cost: 0, stock: 0, min: 0, ...o });
function dados() {
  return {
    app: 'meu-pdv', v: 1, seq: 0, moves: [], sales: [], lots: [], site: [],
    store: { name: 'Loja Teste', cats: ['Camisetas'], fees: { c1: 315, c2: 539, c3: 612, c4: 725, debito: 137 }, events: [], curEv: '', evDay: '' },
    products: [
      { id: 'liso1', name: 'Camiseta', kind: 'liso', cat: '', variants: [v('liso1', 'Preto / M', '', { cost: 2500, stock: 5 }), v('liso1', 'Preto / G', '', { cost: 2500, stock: 5 })] },
      { id: 'p1', name: 'Show Teste', cat: 'Camisetas', variants: [v('p1', 'Camiseta Preto M', 'CP-SHOW-M', { price: 8990, cost: 2500, stock: 2 }), v('p1', 'Camiseta Preto G', 'CP-SHOW-G', { price: 8990, cost: 2500, stock: 0 })] },
      { id: 'p2', name: 'Caneca Teste', cat: '', variants: [v('p2', '', 'CANECA-1', { price: 5000, cost: 1000, stock: 3 })] },
    ],
  };
}
async function abrir({ pedidos, desde } = {}) {
  const d = dados(); if (desde) d.store.pedidosDesde = desde;
  const ctx = await navegador.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await ctx.addInitScript(([dd, ped]) => { if (localStorage.getItem('pdv:v1')) return; localStorage.setItem('pdv:v1', JSON.stringify(dd)); if (ped) localStorage.setItem('pdv:orders', JSON.stringify(ped)); }, [d, pedidos ? { at: Date.now(), list: pedidos } : null]);
  await ctx.route('**/firebase-config.js', r => r.fulfill({ contentType: 'text/javascript', body: 'window.FIREBASE_CONFIG = null;' }));
  await ctx.route('**/index.html', async r => { const res = await r.fetch(); const t = (await res.text()).replace('async function openScan(', 'window.__t = { onCode: raw => onCode(raw), sc, S, D: () => D, render: () => render() };\nasync function openScan('); await r.fulfill({ response: res, body: t }); });
  const p = await ctx.newPage(); const erros = []; p.on('pageerror', e => erros.push(e.message));
  await p.goto(URL_APP); await p.waitForTimeout(500);
  p.D = () => p.evaluate(() => JSON.parse(JSON.stringify(window.__t.D()))); p.erros = erros; p.fechar = () => ctx.close();
  return p;
}
const estoque = (D, sku) => D.products.flatMap(p => p.variants).find(x => x.sku === sku).stock;
async function entrarEvento(p) {
  await p.click('[data-act=mode][data-v=pdv]'); await p.waitForTimeout(300);
  await p.fill('#e-name', 'Evento Teste'); await p.click('[data-act=saveEvent]'); await p.waitForTimeout(400);
}
async function noCarrinho(p, nome, vezes = 1) {
  await p.fill('#q', nome); await p.waitForTimeout(250);
  for (let i = 0; i < vezes; i++) { await p.click('#list [data-act=pick]'); await p.waitForTimeout(150); }
  await p.fill('#q', ''); await p.click('.cb'); await p.waitForTimeout(300);
}

test('venda no evento: produto de uma variação entra com um toque e o Pix finaliza sem taxa', async () => {
  const p = await abrir(); await entrarEvento(p);
  await noCarrinho(p, 'Caneca', 2);
  assert.match(await p.innerText('#c-total'), /100,00/);
  await p.click('.sheet .actions [data-act=payfin][data-v=pix]'); await p.waitForTimeout(300);
  const D = await p.D(), s = D.sales[0];
  assert.deepEqual([s.total, s.pay, s.fee, s.ev.name], [10000, 'pix', 0, 'Evento Teste']);
  assert.equal(estoque(D, 'CANECA-1'), 1); assert.deepEqual(p.erros, []); await p.fechar();
});

test('desconto em % e crédito 2x: total, taxa da maquininha e estoque', async () => {
  const p = await abrir(); await entrarEvento(p);
  await noCarrinho(p, 'Caneca', 2);
  await p.click('[data-act=dpct][data-v="10"]'); await p.waitForTimeout(250);
  assert.match(await p.innerText('#c-total'), /90,00/); assert.match(await p.innerText('#c-ftotal'), /90,00/);
  await p.click('.sheet .actions [data-act=payfin][data-v=credito][data-n="2"]'); await p.waitForTimeout(300);
  const s = (await p.D()).sales[0];
  assert.deepEqual([s.sub, s.disc, s.total, s.inst, s.feeBp, s.fee], [10000, 1000, 9000, 2, 539, Math.round(9000 * 539 / 10000)]); await p.fechar();
});

test('"Sem desconto" desfaz o atalho e o botão da lixeira tira o produto', async () => {
  const p = await abrir(); await entrarEvento(p);
  await noCarrinho(p, 'Caneca', 1);
  await p.click('[data-act=dpct][data-v="20"]'); await p.waitForTimeout(200);
  await p.click('[data-act=dpct][data-v=""]'); await p.waitForTimeout(200);
  assert.match(await p.innerText('#c-total'), /50,00/);
  await p.click('[data-act=cdel]'); await p.waitForTimeout(300);
  assert.equal(await p.evaluate(() => window.__t.S.cart.items.length), 0); await p.fechar();
});

test('carrinho do evento oferece só 1x, 2x e 3x no crédito', async () => {
  const p = await abrir(); await entrarEvento(p);
  await noCarrinho(p, 'Caneca', 1);
  const n = await p.locator('.sheet [data-act=payfin][data-v=credito]').count();
  assert.equal(n, 3); assert.deepEqual(p.erros, []); await p.fechar();
});

test('entrada por QR: soma no pronto e sai do liso; SKU novo cria a variação sozinho', async () => {
  const p = await abrir();
  const r = await p.evaluate(() => { const t = window.__t; t.sc.mode = 'in'; t.sc.undo = []; t.sc.undoL = []; t.onCode('CP-SHOW-M'); t.sc.last = ''; t.sc.lastT = 0; t.onCode('CP-SHOW-GG'); const D = t.D(); return { pronto: D.products[1].variants.map(x => x.label + ':' + x.stock), liso: D.products[0].variants.map(x => x.label + ':' + x.stock) }; });
  assert.deepEqual(r.pronto, ['Camiseta Preto M:3', 'Camiseta Preto G:0', 'Camiseta Preto GG:1']);
  assert.deepEqual(r.liso, ['Preto / M:4', 'Preto / G:5']); // GG não tem liso cadastrado: só soma no pronto
  const novo = (await p.D()).products[1].variants[2]; assert.deepEqual([novo.price, novo.cost > 0], [8990, true]); await p.fechar();
});

const pedido = (n, extra = {}) => ({ id: '9' + n, n: String(n), ts: Date.parse('2026-12-12T12:00:00-03:00'), total: 20000, taxa: 800, juros: 200, custoEnvio: 3000, freteCobrado: 3000, metodo: 'cartao', parcelas: 1, cancelado: false, envio: '', itens: [{ sku: 'CP-SHOW-M', nome: 'Camiseta Show', variacao: 'Preto / M', qtd: 1, preco: 18000 }], ...extra });

test('pedido do site pelo liso: baixa só do liso, mostra o aviso de pronta e desconta taxas, juros e envio', async () => {
  const p = await abrir({ pedidos: [pedido(500)], desde: '2026-12-01' });
  await p.click('[data-act=mode][data-v=site]'); await p.waitForTimeout(300);
  assert.match(await p.innerText('section.card'), /Pronta em estoque: 2/);
  await p.click('[data-act=ordOpen][data-n="500"]'); await p.waitForTimeout(300);
  await p.click('[data-act=siteSrc][data-v=liso]'); await p.waitForTimeout(200);
  assert.match(await p.innerText('#wlines'), /Você já tem 2 prontas/);
  assert.match(await p.innerText('#s-net'), /R\$\s*160,00/); // 200,00 − 8,00 − 2,00 − 30,00
  await p.click('[data-act=siteSave]'); await p.waitForTimeout(300);
  const D = await p.D(), r = D.site[0];
  assert.equal(estoque(D, 'CP-SHOW-M'), 2, 'o pronto não pode mudar');
  assert.equal(D.products[0].variants[0].stock, 4, 'o liso baixa 1');
  assert.deepEqual([r.ord, r.val, r.fee, r.jur, r.frete, r.pack], ['500', 20000, 800, 200, 3000, 300]);
  assert.doesNotMatch(await p.innerText('section.card'), /Pedido 500/); await p.fechar();
});

test('pedido: item sem SKU pede ligação, lembra pelo nome e pedido cancelado já baixado gera alerta', async () => {
  const semSku = pedido(501, { itens: [{ sku: '', nome: 'Camiseta Lisa Preta', variacao: 'Preto / G', qtd: 2, preco: 4000 }] });
  const p = await abrir({ pedidos: [semSku], desde: '2026-12-01' });
  await p.click('[data-act=mode][data-v=site]'); await p.waitForTimeout(300);
  await p.click('[data-act=ordOpen][data-n="501"]'); await p.waitForTimeout(300);
  await p.click('[data-act=siteSave]'); await p.waitForTimeout(200);
  assert.ok(await p.$('.sheet'), 'sem ligar o item, não salva');
  await p.click('[data-act=ordLink]'); await p.fill('#wq', 'camiseta preto g'); await p.waitForTimeout(250);
  await p.click('#wres [data-act=siteAdd]'); await p.waitForTimeout(250);
  await p.click('[data-act=siteSave]'); await p.waitForTimeout(300);
  const D = await p.D();
  assert.equal(D.products[0].variants[1].stock, 3, 'liso G: 5 − 2'); assert.equal(D.site[0].lines[0].src, 'liso');
  assert.deepEqual(Object.values(D.store.skuMap), [D.products[0].variants[1].id]); assert.match(Object.keys(D.store.skuMap)[0], /camiseta lisa preta/);
  await p.evaluate(() => { const o = JSON.parse(localStorage.getItem('pdv:orders')); o.list[0].cancelado = true; localStorage.setItem('pdv:orders', JSON.stringify(o)); });
  await p.reload(); await p.waitForTimeout(400); await p.click('[data-act=mode][data-v=site]'); await p.waitForTimeout(300);
  assert.match(await p.innerText('section.card'), /foi cancelado na Nuvemshop, mas já foi baixado/); await p.fechar();
});

test('pedidos de antes da data de início ou cancelados não entram na lista', async () => {
  const p = await abrir({ pedidos: [pedido(510), pedido(511, { ts: Date.parse('2026-11-01T12:00:00-03:00') }), pedido(512, { cancelado: true })], desde: '2026-12-01' });
  await p.click('[data-act=mode][data-v=site]'); await p.waitForTimeout(300);
  const t = await p.innerText('section.card');
  assert.match(t, /Pedido 510/); assert.doesNotMatch(t, /Pedido 511/); assert.doesNotMatch(t, /Pedido 512/); await p.fechar();
});

test('financeiro: junta eventos e site, desconta tudo e mostra o lucro líquido', async () => {
  const p = await abrir();
  await p.evaluate(() => {
    const t = window.__t, D = t.D(), now = Date.now();
    D.sales.push({ id: 'f1', ts: now, status: 'ok', total: 10000, fee: 300, items: [{ qty: 2, cost: 1000, price: 5000 }], pay: 'pix' });
    D.site.push({ id: 'f2', ts: now, ch: 'site', ord: '900', val: 20000, fee: 800, jur: 200, frete: 3000, pack: 300, cost: 3200, lines: [] });
    t.S.mode = 'fin'; t.S.fp = 'tudo'; t.render();
  });
  const txt = await p.evaluate(() => document.getElementById('app').innerText);
  // vendido 100 + 200 = 300 ; descontos: taxas 3+10 = 13, envio 30, embalagem 3, custo 20+32 = 52 -> lucro 202
  assert.match(txt, /R\$\s*300,00/); assert.match(txt, /R\$\s*202,00/);
  assert.deepEqual(p.erros, []); await p.fechar();
});

test('vendas por fora: anota, edita, apaga e entra no Financeiro', async () => {
  const p = await abrir();
  await p.evaluate(() => { const t = window.__t; t.S.mode = 'fora'; t.S.fp = 'tudo'; t.render(); });
  await p.click('[data-act=foraNew]'); await p.waitForTimeout(200);
  await p.fill('#fo-desc', 'Uniforme da turma'); await p.fill('#fo-cli', 'Escola'); await p.fill('#fo-qty', '10');
  await p.fill('#fo-val', '1000,00'); await p.fill('#fo-cost', '400,00');
  await p.click('[data-act=foraSave]'); await p.waitForTimeout(300);
  let D = await p.D(); assert.deepEqual([D.fora.length, D.fora[0].val, D.fora[0].cost, D.fora[0].qty], [1, 100000, 40000, 10]);
  assert.match(await p.innerText('#app'), /Uniforme da turma/);
  await p.evaluate(() => { const t = window.__t; t.S.mode = 'fin'; t.render(); });
  const fin = await p.innerText('#app');
  assert.match(fin, /R\$\s*600,00/); // lucro 1000 - 400
  await p.evaluate(() => { const t = window.__t; t.S.mode = 'fora'; t.render(); });
  await p.click('[data-act=foraView]'); await p.waitForTimeout(200);
  await p.click('.sheet [data-act=foraDel]'); await p.waitForTimeout(200);
  if (await p.locator('.sheet [data-act=foraDel]').count()) await p.click('.sheet [data-act=foraDel]');
  await p.waitForTimeout(300);
  D = await p.D(); assert.equal(D.fora.length, 0); assert.deepEqual(p.erros, []); await p.fechar();
});
