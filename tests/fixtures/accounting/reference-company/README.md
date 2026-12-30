# The reference company

One invented Quebec restaurant, from 1 January to 31 March 2026. Every name is
invented and no figure comes from a real business.

| File | What it is |
| --- | --- |
| `company.json` | What happened: the days, the bank and card statements, the supplier bills, the invoices, their payments, the bad debt. |
| `worksheet.csv` | The books worked out by hand rules, without the application: a journal line for everything in `company.json`, then the trial balance, the sales, the GST/QST return and the income they add up to. Opens in any spreadsheet. |
| `expected.json` | The totals of the worksheet, for the test to read. |
| `build.mjs` | Writes the three files above. It imports nothing from the application. |

The test `src/__tests__/accounting/referenceCompany.test.js` enters `company.json`
through the application's own functions and compares the result with
`expected.json`, to the cent. It also adds the worksheet's journal up again, so
the expected totals cannot drift from the lines that explain them.

## What is in the quarter

- 60 daily closes (Tuesday to Saturday). Six are closed by shift (two registers);
  one has a discount, one a refund, one has no POS figures (only counted money),
  one has sales that carry no tax, one has a delivery platform, some are a few
  dollars over or short. One day was closed, reopened and closed again.
- A chequing account, a savings account and a credit card: weekly deposits of
  cash and card settlements, rent with tax, payroll, bank and merchant fees, a
  transfer to savings, a payment of the card, purchases on the card (one a meal
  at 50 %).
- 25 supplier bills: food with no tax (zero-rated), taxable drinks, packaging,
  electricity, telephone, a repair, insurance, the accountant, and one business
  meal at 50 %. Twenty are paid by a statement line (two by one payment, one by
  the card), one is paid in two parts, four are still owed.
- 6 catering invoices: four paid, one written off as a bad debt, one still owed.

## Rules used in the worksheet

- GST 5 % and QST 9.975 %, each rounded to the cent on its own.
- A day: cards and cash and delivery platforms on one side; sales before
  discounts and refunds, GST and QST on the other; discounts and refunds to
  Sales returns and allowances; the money over or short to Cash over and short.
- Counted money with no POS figures holds its tax: it is divided by 1.14975.
- A meal: half of the tax is claimed, the other half stays in the expense.
- Money seen on two statements (a transfer, a card payment, a customer payment
  already recorded on its invoice) is booked once.

## Changing it

Edit `build.mjs`, run `node tests/fixtures/accounting/reference-company/build.mjs`
and commit the three files it writes with it. If the test then fails, either the
application is wrong or the rule in the worksheet is: decide which before
changing either.

## Not covered yet

- A bill paid in two parts: the application settles a bill in full or not at
  all (build plan item 4.3). The two payments are put to Accounts payable by
  hand, so the ledger is right, and the test holds an expected failure for the
  bill still showing as owed.
- Invoices and their payments are posted by the main process, which the tests
  cannot load; the test posts the same lines through the shared split rule.
