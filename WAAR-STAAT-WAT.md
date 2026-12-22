# CAMO backend: waar staat wat

De server achter de app. Render zet `main` live; controleren met https://oriven-backand-clean.onrender.com/api/version.

Alles staat in `server/`:

| Wat | Waar |
|---|---|
| Start en de meeste API-adressen | `server.js` |
| Losse groepen API-adressen | `routes/` (publiceren, automations, rapport, cijfers) |
| De echte logica, per onderwerp | `services/` (zie hieronder) |
| Koppelingen met ad-platforms | `services/adConnections.js` (altijd hierlangs), `services/adapters/` |
| Tools van de assistent | `tools/` |
| AI-aanbieder | `providers/` |
| Losse beheerscripts | `scripts/` |
| Uitleg, database-wijzigingen (SQL) | `docs/`, `docs/migrations/` |
| Tests | `tests/`; alleen de tests zonder echte database draaien, nooit `npm test` |
| Lokaal draaien (localhost:5500) | `npm run dev`, of F5 in VS Code |

Belangrijkste services:
- Betalen en toegang: `pricing.js`, `stripeBilling.js`, `subscriptions.js`, `entitlement.js`, `purchases.js`, `creditManager.js`
- Onboarding en marketingplan: `onboardingFlow.js`, `planCatalog.js`, `progressFacts.js`
- Campagnes en publiceren: `campaignSpec.js`, `publishLedger.js`, `campaignActivation.js`, `spendGuard.js`
- Werkruimtes per klant: `workspaces.js`, `workspaceContext.js`, `workspaceReport*.js`
- Automations: `automations/`; weekrapport: `weeklyReport/`; e-mail: `email/`
- Google Ads-toegang tijdens de Google-controle: `googleAdsAccess.js`
