# Trine

Καθημερινές προ-αγωνιστικές προτάσεις για Α' εθνικές. Δύο λίστες, έως 7 η καθεμία:

- **Ιππο alert**: μία πρόταση νίκης ανά παιχνίδι, μόνο όταν συμφωνούν και τα τρία επίπεδα.
- **Book alert**: ισοπαλίες, μόνο όταν και τα τρία επίπεδα δείχνουν υψηλό ποσοστό ισοπαλίας.

Τα τρία επίπεδα: ιστορικό αγώνων πρωταθλήματος μεταξύ των δύο ομάδων, τελευταία 3 χρόνια, φόρμα των τελευταίων 7 αγώνων.
Τα δεδομένα είναι πραγματικά αποτελέσματα από το ESPN. Αν ένας αγώνας δεν έχει αρκετό ιστορικό, δεν προτείνεται. Τίποτα δεν εκτιμάται.

## Τρέξιμο

```
npm start
```

Θέλει Node 18 ή νεότερη. Δεν έχει εξαρτήσεις, οπότε δεν χρειάζεται `npm install`.
Τα tests τρέχουν με `node --test test/*.test.js`. Τα δεδομένα στα tests είναι συνθετικά και χρησιμοποιούνται μόνο εκεί.

## Render

- Build Command: κενό ή `npm install`
- Start Command: `npm start`
- Health Check Path: `/healthz`

## Ρυθμίσεις (προαιρετικές, Environment)

| Όνομα | Προεπιλογή | Τι κάνει |
|---|---|---|
| `DATA_DIR` | `./data` | Πού αποθηκεύονται οι προτάσεις και η cache. Στο Render χωρίς Disk σβήνονται σε κάθε deploy και ξαναϋπολογίζονται. |
| `ADMIN_TOKEN` | κενό | Αν οριστεί, επιτρέπει `POST /api/run` με header `x-admin-token`, για χειροκίνητο υπολογισμό. |
| `MIN_H2H` | 4 | Ελάχιστοι παλιοί αγώνες πρωταθλήματος μεταξύ των δύο ομάδων. |
| `MIN_THREE_YEARS` | 15 | Ελάχιστοι αγώνες εντός και εκτός στα 3 χρόνια. |
| `WIN_MIN` | 0.5 | Ελάχιστο ποσοστό νίκης, για κάθε ομάδα και κάθε επίπεδο (Ιππο). |
| `DRAW_MIN` | 0.34 | Ελάχιστο ποσοστό ισοπαλίας, για κάθε ομάδα και κάθε επίπεδο (Book). |
| `HISTORY_SEASONS` | 8 | Πόσες σεζόν πίσω ψάχνει για ιστορικό μεταξύ δύο ομάδων. |
| `MAX_PER_LIST` | 7 | Μέγιστος αριθμός προτάσεων ανά λίστα. |\n| `REFEREE_PROVIDER` | κενό | Αν οριστεί `sofascore`, ενεργοποιεί την προαιρετική πηγή ορισμών διαιτητών. Χρησιμοποιεί το μη επίσημο δημόσιο web API της Sofascore, χωρίς κλειδί. |

## Endpoints

- `GET /` η σελίδα
- `GET /api/picks` οι προτάσεις (JSON)\n- `GET /api/referees` ορισμοί διαιτητών για τα σημερινά ESPN fixtures και στατιστικά καρτών ανά διοργάνωση (JSON)\n- `GET /api/referees?date=YYYY-MM-DD` ορισμοί για συγκεκριμένη ημερομηνία
- `GET /healthz` έλεγχος ότι τρέχει
- `POST /api/run` χειροκίνητος υπολογισμός, μόνο με `ADMIN_TOKEN`

Το πεδίο `coverage.failed` στο `/api/picks` δείχνει ποιες διοργανώσεις δεν απάντησε το ESPN.
\n### Πηγή διαιτητών (προαιρετική)\n\nΗ ενσωμάτωση Sofascore είναι απομονωμένη στο `providers/sofascore-referee.js`. Για ενεργοποίηση ορίζεται `REFEREE_PROVIDER=sofascore` στο περιβάλλον. Αν η πηγή είναι απενεργοποιημένη, το endpoint επιστρέφει HTTP 503. Αν αποτύχει η πηγή, επιστρέφει HTTP 502· δεν εμφανίζει κενά δεδομένα ως μηδενικά. Η αντιστοίχιση αγώνα απαιτεί ίδια έδρα/φιλοξενούμενο και ώρα έναρξης εντός τεσσάρων ωρών· αμφίσημες αντιστοιχίσεις σημειώνονται ως `ambiguous_match`. Η Sofascore δεν παρέχει επίσημο δημόσιο API για αυτή τη χρήση και μπορεί να αλλάξει τη δομή ή να περιορίσει την πρόσβαση. Τα στατιστικά που επιστρέφονται είναι κάρτες/συμμετοχές ανά διοργάνωση, όχι ακόμη W/D/L ούτε καριέρα διαιτητή απέναντι σε κάθε ομάδα.\n

### WhistleIQ referee career statistics (optional)

Set `WHISTLEIQ_RAPIDAPI_KEY` in Render Environment. The key stays server-side.
The read-only endpoint is:

`GET /api/whistleiq/referees/:officialId/career-stats?timeInterval=ALLTIME&offset=0&limit=20`

Supported intervals are `ALLTIME`, `CURRENT_SEASON`, and `LAST_3_SEASONS`.
The endpoint returns career statistics grouped by competition and preserves absent fields as `null`.
WhistleIQ IDs are provider-specific: do not pass a Sofascore referee ID unless an identity match has been independently verified.
This adapter does not change picks, thresholds, or alert behavior. Synthetic tests use a fake key and fake HTTP responses only.
