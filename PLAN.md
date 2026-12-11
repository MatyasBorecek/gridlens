# gridlens: plán

Aktualizace: 11. 12. 2026

## Cíl

Osobní projekt, který ukáže práci s energetickými daty (časové řady, trh s elektřinou, evropská síť) na veřejných zdrojích. **Celoevropský záběr**: páteří je ENTSO-E Transparency Platform (všechny evropské nabídkové zóny), národní zdroje jsou volitelné adaptéry. Slouží jako hřiště a portfolio pro nabídky práce v energetice.

Zatím **soukromé repo**. O zveřejnění rozhodnu až ve fázi 8.

## Mantinely (platí od prvního commitu)

1. **Jen veřejné zdroje.** Data z ENTSO-E Transparency Platform a z otevřených portálů provozovatelů soustav, znalosti z veřejné dokumentace, článků a norem.
2. **Nic z práce.** Žádný kód, názvy, datové modely, dokumenty ani screenshoty z MIMOSA nebo Fingrid MMS. Ani „jen pro inspiraci“.
3. **Mimo doménu MMS.** Projekt nic nedělá s nabídkami, aktivacemi, optimalizací ani vypořádáním. Jen čte a analyzuje veřejně publikovaná tržní a systémová data.
4. **Vlastní čas, vlastní HW, vlastní účty.** Nic na pracovním notebooku ani pod pracovním účtem.
5. **Doložitelný původ.** Každá doménová znalost má v `docs/sources.md` odkaz na veřejný zdroj. Git historie slouží jako záznam samostatného vývoje.
6. **Bez značek.** Žádné Unicorn, uuApp ani Fingrid MMS. Provozovatelé soustav se zmiňují jen jako veřejné zdroje dat podle jejich licencí.
7. **Licence dat se hlídá v kódu.** Každá řada nese licenci a příznak, jestli ji smím dál šířit. Dashboard a exporty pro web berou jen řady, které to dovolují.

Právní souvislosti jsou v soukromé poznámce `rising-star/notes/2026-12-11-open-source-kandidat.md`, ne tady.

## Jak se odlišit

Pro Python existuje `entsoe-py`, v Node ekosystému nic srovnatelného. gridlens nemá být další tenký klient, ale:

- **jednotný model časové řady** napříč zdroji a zeměmi: UTC, rozlišení (PT15M / PT30M / PT60M / sekundy u frekvence), jednotky, změny rozlišení v čase (přechod SDAC na 15minutový MTU od 1. 10. 2025), dodávkový den v CET bez ohledu na místní čas;
- **registr evropských nabídkových zón** s EIC kódy, časovými pásmy, synchronní oblastí a historií změn (rozdělení DE-AT-LU, italské zóny, synchronizace Pobaltí);
- **CLI + lokální úložiště** (DuckDB / Parquet), aby šlo stáhnout roky dat pro celou Evropu a ptát se v SQL;
- **pár hotových celoevropských analýz** s vlastním výkladem;
- **TypeScript**, stejný toolchain jako rulecast.

## Zdroje dat

| Zdroj | Pokrytí | Klíč | Licence | Role |
|---|---|---|---|---|
| ENTSO-E Transparency Platform | celá Evropa | token (e-mailem) | podmínky ENTSO-E | páteř |
| Energy-Charts (Fraunhofer ISE) | většina Evropy, frekvence kontinentální Evropy po 1 s | ne | CC BY 4.0, **ceny jen pro některé zóny** | adaptér 1, funguje bez klíče |
| Energinet Energi Data Service | DK1, DK2 | ne | CC BY 4.0 | adaptér |
| NESO Data Portal | GB, frekvence po 1 s | ne | NESO Open Licence | adaptér (GB na ENTSO-E od 2021 chybí) |
| ODRÉ éCO2mix | FR | ne | Licence Ouverte 2.0 | adaptér |
| Fingrid Open Data | FI, severská frekvence | klíč zdarma | CC BY 4.0 | adaptér |

Vynechávám: Nord Pool a electricityMaps (licence nedovolují zveřejnění), Elexon (dokud neověřím licenci), SMARD a Statnett (neoficiální endpointy).

Podrobnosti a odkazy jsou v `docs/sources.md`.

## Fáze

**Stav k 11. 12. 2026: S1–S7 hotové, verze 0.1.0 je na `main`.** Každá fáze S1–S7 běžela ve vlastní Claude session nad tímhle repem. Pořadí: S1, pak souběžně S2, S3 a S4, pak souběžně S5 a S6, nakonec S7. Souběžné sessions pracují každá ve vlastním worktree. Technický popis je v `docs/design.md`, zadání pro jednotlivé sessions v `docs/sessions.md`.

**Závěr každé session, než se commitne a pushne:**

1. nový agent udělá technické review kódu, nálezy se opraví;
2. testy pokryjí všechny hlavní průchody a vybrané alternativní toky;
3. commit a push do `main`.

### 0. Příprava (hotovo touhle revizí, zbytek je na mně)

- [x] Plán, design, zdroje, zadání pro sessions.
- [ ] Registrace na ENTSO-E Transparency Platform a žádost o API token (e-mail na jejich podporu; vyřízení trvá dny).
- [ ] Registrace na data.fingrid.fi a API klíč.
- [ ] Klíče do `.env` (je v `.gitignore`), nikdy do commitu.

Vývoj na klíče nečeká: testy běží nad uloženými odpověďmi a Energy-Charts, Energinet, NESO a ODRÉ fungují bez klíče.

### S1. Základ (hotovo)

Toolchain (Node ≥ 20, TypeScript, ESM, vitest, CI na 3 OS), jádro: model řady, rozlišení a intervaly v UTC, dodávkový den a letní čas, registr zón, rozhraní adaptéru, HTTP vrstva (retry, rate limit, dělení období), kostra CLI.

### S2. ENTSO-E (hotovo)

Adaptér pro ceny day-ahead, zatížení a jeho predikci, výrobu podle typu zdroje, predikci větru a slunce, přeshraniční toky, instalovaný výkon. Parsování XML, křivky A01/A03, prázdné odpovědi, ZIP, smíšené rozlišení.

K tomu veřejná data o koordinaci soustav: nabídnuté přeshraniční kapacity, odstávky vedení a zdrojů, objemy redispečinku.

**Výsledek:** postaveno včetně kapacit, odstávek (výroba, zdroje, přenos) a objemů redispečinku. Protiobchody (A91) a náklady na řízení přetížení (A92) vynechány: struktura odpovědi není ve veřejných zdrojích potvrzená (`docs/sources.md`).

### S3. Úložiště a CLI (hotovo)

`gridlens fetch`, inkrementální dotahování, DuckDB / Parquet, `gridlens sql`, `gridlens export`, konfigurační soubor se sledovanými metrikami a zónami.

### S4. Národní adaptéry (hotovo)

Energy-Charts, Energinet, NESO, ODRÉ, Fingrid. JAO (flow-based data pro Core a severskou oblast, aukce kapacit), pokud to licence dovolí. Frekvence pro tři synchronní oblasti. Licence a příznak šiřitelnosti u každé řady.

**Výsledek:** Energy-Charts, Energinet, NESO, ODRÉ a Fingrid hotové, frekvence pro kontinentální Evropu, severskou oblast a GB. **JAO nepostaveno:** podmínky užití nedávají otevřenou licenci (jen omezené „Legitimate Use“, zákaz zpřístupnění třetím stranám a automatického stahování) a dokumentace API Publication Tool není čitelná jako veřejný text, takže z ní nejde vzít datový model. Podrobnosti v `docs/sources.md`.

### S5. Analýzy (hotovo)

Skripty s výstupem a výkladem v `docs/analyses/`:

- záporné ceny napříč Evropou: kde, kdy, jak často a vztah k větru a slunci;
- dopad 15minutového MTU na volatilitu cen;
- cenové rozdíly mezi sousedními zónami a přeshraniční toky;
- frekvence: kontinentální Evropa, severská oblast a GB vedle sebe;
- podíl obnovitelných zdrojů a denní profil ceny;
- kde a jak často přeshraniční kapacita omezuje obchod;
- rezerva výkonu po zónách (zatížení proti dostupnému výkonu po odečtení odstávek).

**Výsledek:** všech sedm analýz jako `gridlens analyse <název>`, výklad v `docs/analyses/`.

### S6. Dashboard (hotovo)

Statický web (Vite, Tailwind CSS, ECharts) nad exportovanými daty: mapa zón s cenami, výrobní mix, toky, frekvence. Žádný backend. Jen řady, které licence dovoluje šířit.

**Výsledek:** hotovo, build je jeden soubor s relativními cestami a otevře se i z `file://` (ověřeno v S7). Data bere z `?data=`, ze složky `data/` vedle stránky, z exportu vybraného na disku, jinak ukáže přibalený vzorek.

### S7. Kvalita a dokumentace (hotovo)

README, `docs/design.md` podle skutečnosti, changelog, verze 0.1.0, kontrolní skript před zveřejněním (klíče, zakázané názvy, zdroje).

**Výsledek:** vše hotové, `npm run check` běží i v CI. Kontrola historie našla adresu firemního npm mirroru v lockfilech čtyř starších commitů; v aktuálním stromu je opraveno, historie se nepřepisovala a nálezy jsou zapsané v `scripts/prepublish-known.json`. Před případným zveřejněním (fáze 8) je potřeba rozhodnout, jestli historii přepsat.

### 8. Rozhodnutí o zveřejnění (ne session, moje rozhodnutí)

- [ ] Nejdřív po skončení smlouvy a uplynutí ochranné lhůty, nebo dřív s písemným souhlasem.
- [ ] Před zveřejněním projít historii: žádné klíče, žádné cizí názvy, všechny zdroje v `docs/sources.md`.
- [ ] Licence MIT a dodržení licencí dat (uvést zdroje).
- [ ] Článek: „Co jsem se naučil o evropském trhu s elektřinou z veřejných dat.“

## Co mi to má přinést

- Doménový slovník a příběh pro pohovory v energetice (TSO, traders, flexibility, VPP).
- Ukázku práce s časovými řadami ve velkém (roky dat, DST, změny rozlišení, desítky zón).
- Druhý projekt vedle rulecastu: jeden pro DX/AI tooling, druhý pro data a doménu.
