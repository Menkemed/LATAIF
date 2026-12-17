// PARTNER-SALDO-TEXTE (18.12.) — Anzeige „wer zahlt wem" aus einer Quelle.
import { NO_OUTSTANDING, partnerBalanceText, partnersBalanceText } from '../../src/core/partners/partner-balance-text';

let PASS = 0, FAIL = 0;
const ok = (c: boolean, m: string) => { if (c) PASS++; else { FAIL++; console.log('  x ' + m); } };
ok(partnerBalanceText(100, 'Bashir') === 'We need to pay Bashir', 'positiv → We need to pay [Name]');
ok(partnerBalanceText(-0.5, 'Bashir') === 'Bashir needs to pay us', 'negativ → [Name] needs to pay us');
ok(partnerBalanceText(0.0004, 'Bashir') === NO_OUTSTANDING && NO_OUTSTANDING === 'No outstanding balance', 'ausgeglichen → No outstanding balance');
ok(partnersBalanceText(5) === 'We need to pay partners' && partnersBalanceText(-5) === 'Partners need to pay us' && partnersBalanceText(0) === NO_OUTSTANDING, 'Summen über Partner');
console.log(`partner-balance-text: ${PASS} passed, ${FAIL} failed`);
if (FAIL) process.exit(1);
