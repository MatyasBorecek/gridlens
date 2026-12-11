// Records real ENTSO-E responses as a reference for hand-building the synthetic test fixtures.
//
//   ENTSOE_API_TOKEN=... node scripts/record-fixtures.mjs [outDir]
//
// The responses are raw dumps of platform data, so they go to `data/entsoe-recordings/` by default, which is
// gitignored: never copy them into `test/fixtures/` as they are. Build a small synthetic fixture with the same
// shape instead (see `test/fixtures/entsoe/README.md`). The token is read from the environment only, is never
// printed, and is scrubbed from every saved body.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const token = process.env.ENTSOE_API_TOKEN?.trim();
if (!token) {
  console.error('record-fixtures: set ENTSOE_API_TOKEN (see .env.example)');
  process.exit(1);
}
const base = process.env.ENTSOE_API_URL ?? 'https://web-api.tp.entsoe.eu/api';
const outDir = resolve(process.argv[2] ?? 'data/entsoe-recordings');

const CZ = '10YCZ-CEPS-----N';
const DE_LU = '10Y1001A1001A82H';
const AT = '10YAT-APG------L';
const FR = '10YFR-RTE------C';

// One day per request keeps the dumps small. Parameters as in docs/design.md §6 and docs/sources.md §1.1.
const requests = [
  ['price-dayahead-de-lu', '202509302200', '202510012200', { documentType: 'A44', in_Domain: DE_LU, out_Domain: DE_LU, 'contract_MarketAgreement.type': 'A01' }],
  ['load-actual-cz-spring-dst', '202503292300', '202503302200', { documentType: 'A65', processType: 'A16', outBiddingZone_Domain: CZ }],
  ['load-forecast-cz-autumn-dst', '202510252200', '202510262300', { documentType: 'A65', processType: 'A01', outBiddingZone_Domain: CZ }],
  ['generation-actual-at', '202506092200', '202506102200', { documentType: 'A75', processType: 'A16', in_Domain: AT }],
  ['generation-forecast-wind-solar-de-lu', '202506092200', '202506102200', { documentType: 'A69', processType: 'A01', in_Domain: DE_LU }],
  ['capacity-installed-fr', '202412312300', '202512312300', { documentType: 'A68', processType: 'A33', in_Domain: FR }],
  ['flow-physical-cz-de-lu', '202506092200', '202506102200', { documentType: 'A11', out_Domain: CZ, in_Domain: DE_LU }],
  ['exchange-scheduled-cz-de-lu', '202506092200', '202506102200', { documentType: 'A09', out_Domain: CZ, in_Domain: DE_LU }],
  ['capacity-offered-cz-de-lu', '202506092200', '202506102200', { documentType: 'A31', out_Domain: CZ, in_Domain: DE_LU, 'auction.Type': 'A01', 'contract_MarketAgreement.Type': 'A01' }],
  ['redispatch-cz-internal', '202506092200', '202506102200', { documentType: 'A63', businessType: 'A85', out_Domain: CZ, in_Domain: CZ }],
  ['outage-generation-cz', '202506092200', '202506102200', { documentType: 'A80', biddingZone_Domain: CZ }],
  ['outage-transmission-cz-de-lu', '202506092200', '202506102200', { documentType: 'A78', out_Domain: CZ, in_Domain: DE_LU }],
];

const scrub = (text) => text.split(token).join('***');

await mkdir(outDir, { recursive: true });
for (const [name, start, end, params] of requests) {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('periodStart', start);
  url.searchParams.set('periodEnd', end);
  url.searchParams.set('securityToken', token);
  try {
    const res = await fetch(url);
    const body = new Uint8Array(await res.arrayBuffer());
    const zip = body[0] === 0x50 && body[1] === 0x4b;
    const file = resolve(outDir, `${name}.${zip ? 'zip' : 'xml'}`);
    // A ZIP holds only platform documents; text bodies are scrubbed in case the platform echoes the request.
    await writeFile(file, zip ? body : scrub(new TextDecoder().decode(body)));
    console.log(`${res.status} ${name} -> ${file}`);
  } catch (err) {
    console.error(`failed ${name}: ${scrub(String(err))}`);
  }
  await new Promise((r) => setTimeout(r, 300)); // far below the 300 requests per minute limit
}
