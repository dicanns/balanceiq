// Which account of the standard chart a category name most likely belongs to.
//
// The numbers are those of the chart seeded in the migrations (5000 food,
// 6000 wages, 6100 rent, ...). An earlier table used another numbering, so it
// sent rent to 6210 (building repairs) and wages to 6110 (Hydro-Quebec); the
// test COA-KW-001 now checks every number here against the seeded chart.
//
// Order matters: the first keyword found in the name wins, so a longer phrase
// sits above the shorter word it contains ("assurance-emploi" above "assurance").
// A word with no account in the standard chart (water, royalties paid) is left
// out: no suggestion is better than a wrong one.
export const COA_KEYWORDS = [
  // cost of goods
  ['nourriture', '5000'], ['aliment', '5000'], ['food', '5000'], ['épicerie', '5000'],
  ['boisson', '5010'], ['beverage', '5010'], ['drink', '5010'],
  ['emballage', '5030'], ['packaging', '5030'], ['contenant', '5030'],
  // payroll
  ['salaire', '6000'], ['salary', '6000'], ['paie', '6000'], ['payroll', '6000'], ['wage', '6000'],
  ['avantage', '6030'], ['benefit', '6030'], ['assurance-emploi', '6030'], ['reer', '6030'],
  ['vacances', '6000'], ['vacation', '6000'],
  // occupancy
  ['loyer', '6100'], ['rent', '6100'], ['bail', '6100'],
  ['électricité', '6110'], ['electricit', '6110'], ['hydro', '6110'], ['énergie', '6110'],
  ['gaz', '6120'], ['gas', '6120'], ['chauffage', '6120'],
  // marketing
  ['publicité', '6300'], ['advertising', '6300'], ['marketing', '6300'], ['promotion', '6310'],
  // office and communications
  ['bureau', '6600'], ['office', '6600'], ['fourniture', '6600'], ['supply', '6600'],
  ['internet', '6140'],
  ['téléphone', '6130'], ['telephone', '6130'], ['cellulaire', '6130'],
  // professional fees, insurance, permits
  ['comptabilité', '6520'], ['accounting', '6520'], ['légal', '6520'], ['legal', '6520'], ['honoraire', '6520'],
  ['assurance', '6500'], ['insurance', '6500'],
  ['permis', '6510'], ['license', '6510'], ['licence', '6510'],
  // maintenance
  ['nettoyage', '6220'], ['cleaning', '6220'], ['ménage', '6220'],
  ['entretien', '6200'], ['maintenance', '6200'], ['réparation', '6200'], ['repair', '6200'],
  // finance
  ['intérêt', '6420'], ['interest', '6420'],
  ['frais bancaire', '6400'], ['bank fee', '6400'], ['frais de service', '6400'],
  ['stripe', '6410'], ['carte', '6410'], ['transaction', '6410'],
  // other
  ['divers', '6900'], ['miscellaneous', '6900'], ['autre', '6900'], ['other', '6900'],
];

// The account number suggested for one category name, or null.
export function suggestAccountNumber(name) {
  const lower = String(name || '').toLowerCase();
  if (!lower) return null;
  for (const [keyword, number] of COA_KEYWORDS) {
    if (lower.includes(keyword)) return number;
  }
  return null;
}
