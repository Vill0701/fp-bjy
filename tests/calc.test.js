import assert from "node:assert/strict";
import { test } from "node:test";
import { allocate, computeFaktur, detectVatMode, inclusiveUnitPrice } from "../src/calc.js";
import { formatSen, mulDiv, ratio } from "../src/money.js";
import { DEFAULT_UNITS } from "../src/satuan.js";
import { buildXml, cleanText, readXml, verifyXml } from "../src/xml.js";

// Data uji buatan, bukan NPWP asli.
const NPWP = "0" + "2".repeat(15);
const data = { items: {}, units: DEFAULT_UNITS };

/** Invoice seperti hasil parseInvoices. lines: [nama, qty, satuan, harga, jumlah, disc]. */
function invoice(lines, summary, extra = {}) {
  const parsed = lines.map(([name, qty, unit, price, total, disc = ""], i) => ({ no: i + 1, name, qty, unit, price, disc, total }));
  const subTotal = parsed.reduce((a, l) => a + l.total, 0);
  const discount = summary?.discount ?? 0;
  const ppn = Math.round(((subTotal - discount) * 11) / 100);
  return {
    number: "J260000001",
    date: "2026-10-09",
    seller: "PT. PENJUAL CONTOH",
    buyerName: "PT. PEMBELI CONTOH",
    buyerNpwp: NPWP,
    pages: [1],
    lines: parsed,
    summary: { subTotal, discount, dpp: Math.round(((subTotal - discount) * 11) / 12), ppn, total: subTotal - discount + ppn, ...summary },
    warnings: [],
    ...extra,
  };
}
const problems = (f) => f.checks.filter((c) => c.level === "error" || c.level === "warn").map((c) => c.message);
const pick = (f, key) => f.lines.map((l) => l[key]);

test("pembulatan dan format angka", () => {
  assert.equal(mulDiv(43000000, 11, 12), 39416667);
  assert.equal(mulDiv(-5, 1, 2), -3);
  assert.equal(ratio([22000000, 1200], [1332]), 19819820); // 220.000 ÷ 1,11 = 198.198,198…
  assert.equal(ratio([5, 1], [2]), 3);
  assert.equal(formatSen(5120120), "51201.2");
  assert.equal(formatSen(12000000), "120000");
  assert.equal(formatSen(13963964), "139639.64");
});

test("harga termasuk PPN dihitung balik dari Harga dan Jumlah di invoice", () => {
  assert.equal(inclusiveUnitPrice(81081, 3, 243243), 90000); // 90.000 ÷ 1,11 = 81.081,08
  assert.equal(inclusiveUnitPrice(366667, 3, 1100000), 407000);
  assert.equal(inclusiveUnitPrice(183784, 1, 183784), 204000);
  // 49.550 bisa berasal dari 55.000 atau 55.001; yang dipilih yang bulat
  assert.equal(inclusiveUnitPrice(49550, 1, 49550), 55000);
  assert.equal(inclusiveUnitPrice(230000, 3, 690000), 255300); // harga bulat: sama persis dengan invoice
  assert.equal(inclusiveUnitPrice(20000, 2.5, 50000), 22200);
  assert.equal(inclusiveUnitPrice(12345, 1, 12345), null); // memang harga sebelum PPN, tidak ada yang bulat
  assert.equal(inclusiveUnitPrice(100000, 3, 200000), null); // Jumlah tidak cocok
});

test("invoice dari harga termasuk PPN dihitung seperti template Excel", () => {
  // Harga termasuk PPN 90.000 × 3 = 270.000; invoice mencetak 81.081 × 3 = 243.243
  const f = computeFaktur(invoice([["SIKU 30 X 30 X 3 X 6M", 3, "BTG", 81081, 243243]]), data);
  assert.deepEqual(problems(f), []);
  assert.ok(f.ready);
  assert.deepEqual(pick(f, "unitInclusive"), [90000]);
  assert.deepEqual(pick(f, "priceSen"), [8108108]);
  assert.deepEqual(pick(f, "taxBaseSen"), [24324324]); // 270.000 ÷ 1,11, bukan 3 × 81.081,08
  assert.deepEqual(pick(f, "otherTaxBaseSen"), [22297297]);
  assert.deepEqual(pick(f, "vatSen"), [2675676]);
  assert.ok(f.checks.some((c) => c.level === "info" && /90\.000 ÷ 1,11 = Rp 81\.081,08/.test(c.message)));
  assert.ok(f.checks.some((c) => c.level === "ok" && /DPP, DPP Nilai Lain, dan PPN faktur sama dengan invoice/.test(c.message)));
  // Sudah sama persis dengan invoice: tidak perlu ada pilihan cara hitung
  assert.equal(f.choice, "template");
  assert.deepEqual(f.options, []);
  assert.deepEqual(f.compared.map((c) => [c.label, c.want, c.diff]), [["DPP", 243243, 0], ["DPP Nilai Lain", 222973, 0], ["PPN", 26757, 0]]);
});

const options = (f) => f.options.map((o) => [o.key, o.matches]);

test("Jumlah baris selisih Rp 1 dari Sub Total karena pembulatan di invoice: tetap siap tanpa edit, dengan pilihan", () => {
  // Excel menyimpan 270.000 ÷ 1,11 = 243.243,24 dan 290.000 ÷ 1,11 = 261.261,26 lalu mencetak 243.243 dan 261.261
  // (jumlahnya 504.504), sedangkan Sub Total dijumlah sebelum dibulatkan: 504.504,50 dicetak 504.505.
  const summary = { subTotal: 504505, dpp: 462462, ppn: 55495, total: 560000 };
  const f = computeFaktur(invoice([["SIKU", 3, "BTG", 81081, 243243], ["HOLLO", 2, "BTG", 130631, 261261]], summary), data);
  assert.deepEqual(problems(f), []);
  assert.ok(f.ready);
  assert.ok(f.checks.some((c) => c.level === "info" && /Jumlah semua baris \(Rp 504\.504\) selisih Rp 1 dari Sub Total \(Rp 504\.505\)/.test(c.message)));
  assert.equal(Math.round(f.totals.taxBaseSen / 100), 504505); // DPP faktur tetap sama dengan Sub Total
  // Dua pilihan ditampilkan; template Excel lebih banyak cocok dengan invoice, jadi itu yang dipakai
  assert.deepEqual(options(f), [["template", 2], ["subtotal", 1]]);
  assert.equal(f.choice, "template");

  // Selisih yang besar (mis. ada baris yang tidak terbaca) tetap ditolak, tanpa pilihan
  const missing = computeFaktur(invoice([["SIKU", 3, "BTG", 81081, 243243]], summary), data);
  assert.equal(missing.ready, false);
  assert.ok(problems(missing).some((m) => /tidak sama dengan Sub Total/.test(m)));
  assert.deepEqual(missing.options, []);
});

test("DPP dipaskan dengan Sub Total kalau itu yang membuat faktur sama dengan invoice; bisa dipilih manual", () => {
  // 55.000 × 4 dan 90.000 × 3 termasuk PPN. Cara template: DPP 441.441,44 dan DPP nilai lain 404.654,65 (invoice 404.654).
  const inv = invoice([["BESI A", 4, "BTG", 49550, 198198], ["BESI B", 3, "BTG", 81081, 243243]]);
  const f = computeFaktur(inv, data);
  assert.deepEqual(options(f), [["template", 2], ["subtotal", 3]]);
  assert.equal(f.choice, "subtotal");
  assert.deepEqual(problems(f), []);
  assert.ok(f.ready);
  // Selisih −0,44 masuk ke baris terbesar (baris 2); DPP nilai lain dan PPN baris itu dihitung ulang
  assert.deepEqual(pick(f, "taxBaseSen"), [19819820, 24324280]);
  assert.deepEqual(pick(f, "otherTaxBaseSen"), [18168168, 22297257]);
  assert.deepEqual(pick(f, "vatSen"), [2180180, 2675671]);
  assert.deepEqual(pick(f, "priceSen"), [4954955, 8108108]); // harga satuan tidak berubah
  assert.equal(f.totals.taxBaseSen, 44144100);
  assert.ok(f.compared.every((c) => c.diff === 0));
  assert.ok(f.checks.some((c) => c.level === "info" && c.message === "DPP dipaskan dengan Sub Total invoice: selisih Rp 0,44 dimasukkan ke baris 2"));

  // Pengguna tetap bisa memilih cara template Excel; selisih Rp 1 hanya jadi info
  const template = computeFaktur({ ...inv, roundingFix: "template" }, data);
  assert.equal(template.choice, "template");
  assert.deepEqual(pick(template, "taxBaseSen"), [19819820, 24324324]);
  assert.deepEqual(problems(template), []);
  assert.ok(template.checks.some((c) => c.level === "info" && /DPP Nilai Lain faktur .* beda Rp 1/.test(c.message)));
});

test("harga bulat sebelum PPN: angka faktur sama persis dengan invoice", () => {
  const f = computeFaktur(invoice([["CNP 150", 32, "BTG", 526000, 16832000], ["PLAT 12", 1, "LBR", 3630000, 3630000], ["PLAT 8", 20, "PIECE", 20000, 400000]]), data);
  assert.deepEqual(problems(f), []);
  assert.deepEqual(pick(f, "priceSen"), [52600000, 363000000, 2000000]);
  assert.deepEqual(pick(f, "taxBaseSen"), [1683200000, 363000000, 40000000]);
  assert.deepEqual(pick(f, "otherTaxBaseSen"), [1542933333, 332750000, 36666667]);
  assert.deepEqual(pick(f, "vatSen"), [185152000, 39930000, 4400000]);
  assert.deepEqual(pick(f, "code"), ["720000", "720000", "720000"]);
  assert.deepEqual(pick(f, "unit"), ["UM.0021", "UM.0020", "UM.0021"]);
  assert.deepEqual(f.buyer, { npwp: NPWP, nitku: NPWP + "000000" });
  assert.equal(f.trxCode, "04");
});

test("harga ganjil sebelum PPN dipakai apa adanya", () => {
  const f = computeFaktur(invoice([["BARANG GANJIL", 1, "BTG", 12345, 12345]]), data);
  assert.deepEqual(problems(f), []);
  assert.deepEqual([f.lines[0].unitInclusive, f.lines[0].priceSen, f.lines[0].taxBaseSen], [null, 1234500, 1234500]);
});

test("diskon per baris seperti invoice asli: potongan per unit jadi Potongan Harga, siap tanpa peringatan", () => {
  // Bentuk invoice berdiskon asli (lihat contoh/harapan.json): kolom Disc 10.000 = potongan per batang,
  // Jumlah = Qty × (Harga − Disc)
  const f = computeFaktur(invoice([["SIKU 40/4 X 6MTR", 2, "BTG", 120000, 220000, "10.000"], ["STRIP 5 X 30 X 6MTR", 1, "BTG", 135000, 125000, "10.000"]]), data);
  assert.deepEqual(problems(f), []);
  assert.ok(f.ready);
  assert.deepEqual(pick(f, "priceSen"), [12000000, 13500000]); // harga satuan sebelum diskon
  assert.deepEqual(pick(f, "discountSen"), [2000000, 1000000]);
  assert.deepEqual(pick(f, "taxBaseSen"), [22000000, 12500000]);
  assert.deepEqual(pick(f, "otherTaxBaseSen"), [20166667, 11458333]);
  assert.deepEqual(pick(f, "vatSen"), [2420000, 1375000]);
  assert.equal(f.totals.discountSen, 3000000);
  assert.deepEqual(f.compared.map((c) => [c.label, c.want, c.diff]), [["DPP", 345000, 0], ["DPP Nilai Lain", 316250, 0], ["PPN", 37950, 0]]);
  assert.ok(f.checks.some((c) => c.level === "info" && c.message.startsWith("Diskon 2 baris (total Rp 30.000) masuk ke faktur sebagai Potongan Harga")));
});

test("diskon di sebagian baris: baris tanpa diskon tetap dihitung dari harga termasuk PPN", () => {
  // Baris 2 tanpa diskon: 90.000 termasuk PPN ÷ 1,11 × 3 = 243.243,24, seperti di template Excel.
  // Sub Total 463.243,24 → 463.243; DPP 424.639,97 → 424.640; PPN 50.956,76 → 50.957
  const inv = invoice([["SIKU", 2, "BTG", 120000, 220000, "10.000"], ["HOLLO", 3, "BTG", 81081, 243243]], { subTotal: 463243, dpp: 424640, ppn: 50957, total: 514200 });
  const f = computeFaktur(inv, data);
  assert.deepEqual(problems(f), []);
  assert.deepEqual(pick(f, "unitInclusive"), [null, 90000]);
  assert.deepEqual(pick(f, "discountSen"), [2000000, 0]);
  assert.deepEqual(pick(f, "taxBaseSen"), [22000000, 24324324]);
  assert.equal(f.choice, "template");
  assert.ok(f.compared.every((c) => c.diff === 0));
  assert.ok(f.checks.some((c) => c.level === "info" && c.message.startsWith("Diskon baris 1 (total Rp 20.000)")));
});

test("diskon di bawah invoice: dibagi ke semua baris, dengan peringatan karena belum ada contohnya", () => {
  // Diskon 10% per baris dan diskon invoice 18.000 dibagi menurut Jumlah
  const inv = invoice([["A", 2, "BTG", 100000, 180000, "10%"], ["B", 1, "BTG", 180000, 180000]], { discount: 18000 });
  const f = computeFaktur(inv, data);
  assert.deepEqual(pick(f, "priceSen"), [10000000, 18000000]);
  assert.deepEqual(pick(f, "discountSen"), [2900000, 900000]);
  assert.deepEqual(pick(f, "taxBaseSen"), [17100000, 17100000]);
  assert.deepEqual(problems(f), [
    "Diskon di bawah invoice (Rp 18.000) dibagi ke semua baris menurut Jumlah. Belum ada contoh invoice seperti ini, jadi cek lagi potongan harganya di Coretax.",
  ]);
  assert.ok(f.ready);
});

test("invoice yang harganya sudah termasuk PPN", () => {
  // Total = Sub Total; PPN 11/111 × 270.000 = 26.757
  const inv = invoice([["A", 3, "BTG", 90000, 270000]], { ppn: 26757, total: 270000, dpp: undefined });
  delete inv.summary.dpp;
  assert.equal(detectVatMode(inv.summary, 1), "inclusive");
  const f = computeFaktur(inv, data);
  assert.deepEqual(problems(f), []);
  assert.deepEqual([f.lines[0].priceSen, f.lines[0].taxBaseSen, f.lines[0].vatSen], [8108108, 24324324, 2675676]);
});

test("Qty × Harga yang jauh dari Jumlah diperingatkan", () => {
  const f = computeFaktur(invoice([["A", 3, "BTG", 100000, 290000]]), data);
  assert.ok(problems(f).some((m) => /Baris 1: Qty × Harga/.test(m)));
});

test("NPWP pembeli: dari invoice, 15 digit, kosong, atau diisi manual", () => {
  const fifteen = computeFaktur(invoice([["A", 1, "BTG", 100000, 100000]], {}, { buyerNpwp: NPWP.slice(1) }), data);
  assert.equal(fifteen.buyer.npwp, NPWP);

  const none = computeFaktur(invoice([["A", 1, "BTG", 100000, 100000]], {}, { buyerNpwp: "" }), data);
  assert.equal(none.buyer, null);
  assert.ok(problems(none).includes("NPWP pembeli tidak ada di invoice. Isi manual."));
  assert.equal(none.ready, false);

  const zeros = computeFaktur(invoice([["A", 1, "BTG", 100000, 100000]], {}, { buyerNpwp: "0".repeat(16) }), data);
  assert.equal(zeros.ready, false);

  const other = "0" + "3".repeat(15);
  const manual = computeFaktur(
    invoice([["A", 1, "BTG", 100000, 100000]], {}, { buyerNpwp: "", override: { npwp: other, nitku: other + "000001", trxCode: "03" } }),
    data,
  );
  assert.deepEqual(manual.buyer, { npwp: other, nitku: other + "000001" });
  assert.equal(manual.trxCode, "03");
  assert.ok(manual.ready);
});

test("invoice dari penjual lain ditolak; beda spasi atau huruf besar tidak masalah", () => {
  const inv = invoice([["A", 1, "BTG", 100000, 100000]]);
  assert.ok(computeFaktur(inv, data, { sellerName: "pt.  penjual contoh" }).ready);
  const other = computeFaktur(inv, data, { sellerName: "PT. PENJUAL LAIN" });
  assert.equal(other.ready, false);
  assert.match(problems(other)[0], /dari PT\. PENJUAL CONTOH, bukan PT\. PENJUAL LAIN/);
});

test("kode barang bawaan, kode yang diubah, dan satuan yang belum dikenal", () => {
  const items = { "PIPA KHUSUS": { coretaxCode: "730000", unit: "" }, "BAUT SET": { coretaxCode: "", unit: "UM.0019" } };
  const inv = invoice([["PIPA  khusus", 1, "BTG", 100000, 100000], ["BAUT SET", 1, "BTG", 100000, 100000], ["CAT", 1, "KALENG", 100000, 100000]]);
  const f = computeFaktur(inv, { items, units: DEFAULT_UNITS }, { goodsCode: "720000" });
  assert.deepEqual(pick(f, "code"), ["730000", "720000", "720000"]);
  assert.deepEqual(pick(f, "unit"), ["UM.0021", "UM.0019", ""]);
  assert.deepEqual(problems(f), ["Satuan Coretax belum diisi untuk 1 baris"]);
});

test("ringkasan tidak cocok dengan rumus PPN ditandai", () => {
  const f = computeFaktur(invoice([["A", 1, "BTG", 100000, 100000]], { ppn: 5000 }), data);
  assert.equal(f.ready, false);
  assert.ok(problems(f).some((m) => /PPN di invoice tidak cocok/.test(m)));
});

test("invoice tanpa PPN (PPN dan DPP \"-\"): DPP Nilai Lain dan PPN dihitung otomatis, faktur 04 dengan tanda PPN 0", () => {
  const zero = { dpp: 0, ppn: 0, total: 750000 };
  const f = computeFaktur(invoice([["CNP 75 X 45 X 2MM X 6000MM", 3, "BTG", 250000, 750000]], zero), data);
  assert.deepEqual(problems(f), []);
  assert.ok(f.ready);
  assert.equal(f.vatMode, "zero");
  assert.equal(f.trxCode, "04");
  assert.deepEqual(pick(f, "priceSen"), [25000000]);
  assert.deepEqual(f.totals, { discountSen: 0, taxBaseSen: 75000000, otherTaxBaseSen: 68750000, vatSen: 8250000 });
  assert.deepEqual(f.compared.map((c) => [c.label, c.diff]), [["DPP", 0]]); // PPN 0 di invoice tidak dibandingkan
  assert.ok(f.checks.some((c) => c.level === "info" && /tanpa PPN/.test(c.message) && /07/.test(c.message)));

  // Harga tidak dihitung balik dari harga termasuk PPN: angka invoice dipakai apa adanya
  const odd = computeFaktur(invoice([["SIKU", 3, "BTG", 81081, 243243]], { dpp: 0, ppn: 0, total: 243243 }), data);
  assert.deepEqual(problems(odd), []);
  assert.deepEqual([odd.lines[0].unitInclusive, odd.lines[0].priceSen, odd.totals.taxBaseSen], [null, 8108100, 24324300]);

  // Diskon per baris tetap jadi Potongan Harga
  const disc = computeFaktur(invoice([["CNP", 3, "BTG", 250000, 720000, "10.000"]], { dpp: 0, ppn: 0, total: 720000 }), data);
  assert.deepEqual(problems(disc), []);
  assert.deepEqual([disc.lines[0].discountSen, disc.totals.taxBaseSen, disc.totals.vatSen], [3000000, 72000000, 7920000]);
});

test("PPN 0 tapi Total tidak sama dengan Sub Total tetap ditahan", () => {
  assert.equal(detectVatMode({ subTotal: 750000, discount: 0, ppn: 0, total: 750000 }, 1), "zero");
  assert.equal(detectVatMode({ subTotal: 750000, discount: 0, ppn: 0, total: 832500 }, 1), "unknown");
  assert.equal(detectVatMode({ subTotal: 750000, discount: 0, ppn: 0 }, 1), "unknown"); // Total tidak terbaca
  const f = computeFaktur(invoice([["A", 1, "BTG", 100000, 100000]], { dpp: 0, ppn: 0, total: 111000 }), data);
  assert.equal(f.ready, false);
});

test("diskon total dibagi proporsional dan jumlahnya pas", () => {
  assert.deepEqual(allocate(1000000, [10000000, 5000000, 5000000]), [500000, 250000, 250000]);
  const parts = allocate(100000, [3333300, 3333300, 3333400]);
  assert.equal(parts.reduce((a, b) => a + b, 0), 100000);
});

test("XML: nama dan alamat pembeli pengganti, email '-', BOM dan CRLF", () => {
  const f = computeFaktur(invoice([["SIKU <A&B>", 3, "BTG", 81081, 243243]]), data);
  const xml = buildXml({ tin: NPWP, idtku: NPWP + "000000" }, [f]);
  assert.ok(xml.startsWith("﻿<?xml version=\"1.0\" encoding=\"utf-8\"?>\r\n<TaxInvoiceBulk "));
  assert.ok(!xml.endsWith("\n"));
  for (const part of [
    "<BuyerName>KONGSO PPN</BuyerName>",
    "<BuyerAdress>BEKASI</BuyerAdress>",
    "<BuyerEmail>-</BuyerEmail>",
    `<BuyerIDTKU>${NPWP}000000</BuyerIDTKU>`,
    "<Code>720000</Code>",
    "<Name>SIKU &lt;A&amp;B&gt;</Name>",
    "<Price>81081.08</Price>",
    "<TaxBase>243243.24</TaxBase>",
    "<OtherTaxBase>222972.97</OtherTaxBase>",
    "<VAT>26756.76</VAT>",
  ]) {
    assert.ok(xml.includes(part), part);
  }
  assert.throws(() => buildXml({ tin: NPWP, idtku: NPWP + "000000" }, [{ ...f, ready: false }]), /belum lengkap/);
});

const SELLER = { tin: NPWP, idtku: NPWP + "000000" };

/** Faktur contoh untuk uji XML: harga termasuk PPN, diskon per unit, dan pilihan "DPP pas dengan Sub Total". */
function sampleFakturs() {
  return [
    computeFaktur(invoice([["SIKU <A&B>", 3, "BTG", 81081, 243243]]), data),
    computeFaktur({ ...invoice([["SIKU", 2, "BTG", 120000, 220000, "10.000"], ["STRIP", 1, "BTG", 135000, 125000, "10.000"]]), number: "J260000002" }, data),
    computeFaktur({ ...invoice([["BESI A", 4, "BTG", 49550, 198198], ["BESI B", 3, "BTG", 81081, 243243]]), number: "J260000003" }, data),
  ];
}

test("XML dibaca ulang: isi dan total tiap faktur sama dengan yang dihitung", () => {
  const fakturs = sampleFakturs();
  assert.equal(fakturs[2].choice, "subtotal");
  const xml = buildXml(SELLER, fakturs);
  const read = readXml(xml);
  assert.equal(read.tin, NPWP);
  assert.deepEqual(read.fakturs.map((x) => x.number), ["J260000001", "J260000002", "J260000003"]);
  read.fakturs.forEach((x, i) => {
    const f = fakturs[i];
    assert.deepEqual([x.date, x.trxCode, x.buyerTin, x.buyerIdtku, x.sellerIdtku], [f.date, f.trxCode, f.buyer.npwp, f.buyer.nitku, SELLER.idtku]);
    assert.deepEqual(x.totals, f.totals);
    assert.deepEqual(
      x.lines.map((l) => [l.name, l.code, l.unit, l.qty, l.priceSen, l.discountSen, l.taxBaseSen, l.otherTaxBaseSen, l.vatSen]),
      f.lines.map((l) => [l.name, l.code, l.unit, l.qty, l.priceSen, l.discountSen, l.taxBaseSen, l.otherTaxBaseSen, l.vatSen]),
    );
  });
  assert.deepEqual(verifyXml(xml, SELLER, fakturs), []);
});

test("pemeriksaan XML menemukan isi yang berbeda dari layar atau dari aturan Coretax", () => {
  const fakturs = sampleFakturs();
  const xml = buildXml(SELLER, fakturs);
  const check = (changed) => verifyXml(changed, SELLER, fakturs);
  assert.deepEqual(check(xml.replace("<VAT>26756.76</VAT>", "<VAT>26756.86</VAT>")), [
    "J260000001: baris 1: PPN di XML tidak sama dengan di layar",
    "J260000001: baris 1: PPN tidak sama dengan 12% × DPP Nilai Lain",
    "J260000001: total faktur di XML tidak sama dengan rekap",
  ]);
  assert.deepEqual(check(xml.replace("<RefDesc>J260000002</RefDesc>", "<RefDesc>J260000001</RefDesc>")), [
    "J260000001: nomor referensi muncul lebih dari sekali",
    "J260000002: nomor referensi di XML tidak sama dengan di layar",
  ]);
  // Potongan Harga baris 1 invoice kedua (Rp 20.000) hilang
  assert.deepEqual(check(xml.replace("<TotalDiscount>20000</TotalDiscount>", "<TotalDiscount>0</TotalDiscount>")), [
    "J260000002: baris 1: Potongan Harga di XML tidak sama dengan di layar",
    "J260000002: baris 1: DPP tidak sama dengan Harga × Qty − Potongan Harga",
    "J260000002: total faktur di XML tidak sama dengan rekap",
  ]);
  assert.deepEqual(check(xml.replace(/<Unit>UM\.0021<\/Unit>/, "<Unit>Piece</Unit>")), [
    "J260000001: baris 1: satuan harus kode UM.xxxx dan sama dengan di layar",
  ]);
  const firstInvoice = xml.split("<TaxInvoice>")[1];
  assert.deepEqual(check(xml.replace(`<TaxInvoice>${firstInvoice}`, "")), ["XML berisi 2 faktur, seharusnya 3"]);
  // NPWP penjual di Pengaturan berbeda dengan isi XML
  assert.deepEqual(verifyXml(xml, { ...SELLER, tin: "0" + "5".repeat(15) }, fakturs), ["NPWP penjual di XML tidak sama dengan Pengaturan, atau bukan 16 angka"]);
});

test("karakter kontrol dari teks PDF dibuang dari XML, teks lain tetap utuh", () => {
  const f = computeFaktur(invoice([["PIPA\u0007 HITAM", 1, "BTG", 100000, 100000]]), data);
  const xml = buildXml(SELLER, [f]);
  assert.ok(xml.includes("<Name>PIPA HITAM</Name>"));
  assert.deepEqual(verifyXml(xml, SELLER, [f]), []);
  // Huruf (termasuk F dan E), angka, tanda baca, dan huruf beraksen tidak boleh ikut terbuang
  const text = 'FE fe EF PLAT 1/2" X 6M ÉÜ (A-Z), 0-9; :';
  assert.equal(cleanText(text), text);
  const chars = (...codes) => String.fromCharCode(...codes);
  assert.equal(cleanText(`A${chars(0)}B${chars(0xfffe)}C${chars(0xffff)}D${chars(0x1f)}`), "ABCD");
});

test("bagian invoice yang bermasalah ditandai untuk Lihat PDF", () => {
  const good = computeFaktur(invoice([["A", 1, "BTG", 100000, 100000]]), data);
  assert.deepEqual(good.flags, { lines: [], summary: [], header: [] });
  // Baris 2: Qty × Harga jauh dari Jumlah; NPWP tidak ada; Jumlah baris tidak sama dengan Sub Total
  const bad = computeFaktur(invoice([["A", 1, "BTG", 100000, 100000], ["B", 3, "BTG", 100000, 290000]], { subTotal: 500000 }, { buyerNpwp: "" }), data);
  assert.deepEqual(bad.flags.lines, [1]);
  assert.ok(bad.flags.summary.includes("subTotal"));
  assert.deepEqual(bad.flags.header, ["npwp"]);
});

test("baris yang tidak terbaca lengkap menahan faktur; setelah dihapus faktur siap, nomor baris tetap seperti invoice", () => {
  // Baris 2: catatan yang terbaca sebagai barang, tanpa Qty, Harga, dan Jumlah
  const base = invoice([["A", 1, "BTG", 100000, 100000], ["B", 1, "BTG", 50000, 50000]]);
  const weird = { no: 2, name: "", qty: null, unit: "", price: null, disc: "", total: null, issues: ["Qty kosong", 'Harga berisi "TITIP", bukan angka', "Jumlah kosong"] };
  const inv = { ...base, lines: [base.lines[0], weird, { ...base.lines[1], no: 3 }] };
  const f = computeFaktur(inv, data);
  assert.equal(f.ready, false);
  assert.ok(f.checks.some((c) => c.level === "error" && c.message === 'Baris 2 tidak terbaca lengkap (Qty kosong; Harga berisi "TITIP", bukan angka; Jumlah kosong). Kalau ini bukan barang, hapus baris ini.'));
  assert.deepEqual(f.flags.lines, [1]);
  assert.deepEqual(f.lines.map((l) => l.incomplete), [false, true, false]);
  // Satuannya juga kosong, tapi tidak diminta diisi: baris ini sudah ditahan dan pilihannya dihapus
  assert.ok(!f.checks.some((c) => /Satuan Coretax belum diisi/.test(c.message)));
  assert.deepEqual(f.removed, []);

  // Dihapus: faktur siap, baris faktur tetap bernomor 1 dan 3 seperti di invoice
  const g = computeFaktur({ ...inv, removed: [2] }, data);
  assert.deepEqual(problems(g), []);
  assert.ok(g.ready);
  assert.deepEqual(g.lines.map((l) => l.no), [1, 3]);
  assert.deepEqual(g.removed, [2]);
  assert.ok(g.checks.some((c) => c.level === "info" && c.message === "Baris 2 dihapus dari faktur atas pilihanmu"));

  // Pesan diskon menyebut nomor baris invoice, bukan urutan setelah ada yang dihapus
  const disc = { ...base.lines[1], no: 3, price: 60000, disc: "10000", total: 50000 };
  const d = computeFaktur({ ...base, summary: { ...base.summary }, lines: [base.lines[0], weird, disc], removed: [2] }, data);
  assert.ok(d.checks.some((c) => /^Diskon baris 3 /.test(c.message)), d.checks.map((c) => c.message).join("\n"));

  // Yang terhapus ternyata barang asli: ketahuan karena Jumlah baris tidak lagi sama dengan Sub Total
  const h = computeFaktur({ ...inv, removed: [2, 3] }, data);
  assert.equal(h.ready, false);
  assert.ok(problems(h).some((m) => /tidak sama dengan Sub Total/.test(m)));

  // Catatan label LUNAS dari pembaca PDF hanya info, tidak menahan faktur
  const n = computeFaktur({ ...base, notes: ['Tulisan "LUNAS" di tabel diabaikan: itu label, bukan barang'] }, data);
  assert.ok(n.ready);
  assert.ok(n.checks.some((c) => c.level === "info" && /LUNAS/.test(c.message)));

  // Baris yang terbaca lengkap tapi punya catatan (mis. nama dua baris) cukup diperingatkan
  const w = computeFaktur({ ...base, lines: [{ ...base.lines[0], issues: ["nama barang tertulis lebih dari satu baris, cek apakah sudah benar"] }, base.lines[1]] }, data);
  assert.deepEqual(problems(w), ['Baris 1 "A": nama barang tertulis lebih dari satu baris, cek apakah sudah benar']);
  assert.ok(w.ready);
});
