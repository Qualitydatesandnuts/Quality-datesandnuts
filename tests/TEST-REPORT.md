# Full-stack test report — Quality Dates and Nuts

Branch `bugfix` · December 2026 · run locally on Windows 11, PostgreSQL 17, Node 24, Chrome and Edge.

## Summary

| Suite | Tool | Tests | First run | Final run |
|---|---|---|---|---|
| API, auth, security, database | Vitest | 157 | 133 passed, 24 failed | **157 passed** |
| Browser end-to-end (desktop Chrome, Edge, mobile, tablet) | Playwright | 70 | Several failures: most were test selectors, plus 4 real app bugs (items 22–25 below) | **69 passed, 1 skipped by design** |
| Page quality (4 pages × mobile and desktop) | Lighthouse | 8 audits | Accessibility 96–100 | **Accessibility 100, Best practices 100 everywhere** |
| Dependency security | npm audit | — | 14 vulnerabilities (6 in production packages) | **0** |

**Overall health: good.** Every shopping flow works end to end: browse, filter, search, pick a pack size, add to cart, check out, pay, confirm, track the order and see it in the account. The admin portal also works. The weak spot is mobile load speed (see "Remaining issues").

## How the tests run safely

- Tests use a throwaway copy of the database (`qdn_test`). They never touch the real `qdn` data. The test server refuses to start against any database not named `qdn_test`.
- Payments use a fake Razorpay on the local machine, so no real Razorpay order or charge is ever created. The live keys in `server/.env` are never loaded during tests.
- WhatsApp, e-mail and owner alerts are switched off during tests. They only log.

Commands:

```
npm test                 # API tests (needs: CREATE DATABASE qdn_test TEMPLATE qdn)
npm run test:e2e         # build, then browser tests
npm run test:lighthouse  # needs `node tests/support/serve.mjs` running
```

## Bugs found and fixed

### Security
1. If `JWT_SECRET` was unset, login tokens were signed with a secret written in the code, so anyone could forge an admin login. A random secret is now generated and stored instead.
2. A new install created the admin account with the password `admin123`. It now uses `ADMIN_PASSWORD`, or a random password that is printed once.
3. Logins had no limit on guesses. Ten wrong passwords now lock that e-mail for 15 minutes from that address.
4. Uploaded SVG images could run scripts on the site's domain. They are now served with a locked-down content policy.
5. The customer CSV export allowed formula injection when opened in Excel.
6. The Google Merchant feed broke on product names containing `&`, which made it invalid XML.
7. Sending a non-text password crashed the server with a 500 error. Malformed password hashes are now rejected safely.
8. Added standard security headers and removed the `X-Powered-By` header.
9. Fixed 14 npm vulnerabilities, including qs, body-parser, react-router and nodemailer (upgraded to v10; e-mail sending was re-checked).

### Orders, payments and loyalty
10. Loyalty points and the referral bonus were credited when an order was placed, even if it was never paid. They are now credited only once payment is confirmed.
11. Cancelling an order did not return the stock or reverse points. Cancellation now restores stock, refunds redeemed points and removes points that were credited, exactly once.
12. A cancelled order could be reopened or marked paid. Both are now blocked.
13. An invalid status in the admin order update still changed part of the order. The status is now checked first.
14. Customers often could not track their order if they typed their phone number differently (`+91 …` vs `…`). Phone matching now ignores formatting.
15. Abandoned carts were never marked recovered when the customer later ordered, because of the same phone-format mismatch.
16. Orders accepted invalid phone numbers, PIN codes and e-mails, and unlimited items. These are now validated.

### Other backend fixes
17. Registration accepted invalid e-mail addresses.
18. Subscriptions accepted unknown plans and bad contact details.
19. Editing a blog draft published it.
20. Unknown `/api/...` addresses returned an HTML page instead of a JSON error.
21. Added missing database indexes on payment ID and category.

### Website (frontend)
22. **The checkout phone check was broken in current Chrome and Edge.** The field's pattern was an invalid regular expression there, so browsers ignored it and logged an error on every checkout.
23. After signing in or registering, the account page showed no points balance or referral code until a page reload.
24. The cart drawer could not be closed with Escape and was not announced as a dialog to screen readers.
25. The cart and wishlist labels said "1 items".
26. **The home page downloaded a 10 MB video before anyone scrolled to it.** It now loads only when the video comes into view, with a poster image meanwhile. Home page weight went from 10.6 MB to 1.0 MB.
27. Two product photos were about 2 MB each. They are resized to 900 px wide, which is still sharp on high-resolution phones.
28. The admin portal code was downloaded by every shopper. Admin and rarely used pages now load on demand, which shrank the main script from 589 KB to 488 KB.
29. Fonts now load from the page head rather than through a chained CSS import.
30. Accessibility fixes: low-contrast gold category label on the product page, product-card link names, the logo link name, and heading order on the shop page.

## Lighthouse scores (final)

| Page | Device | Performance | Accessibility | Best practices | SEO |
|---|---|---|---|---|---|
| Home | Mobile / Desktop | 44 / 61 | 100 / 100 | 100 / 100 | 100 / 100 |
| Shop | Mobile / Desktop | 58 / 96 | 100 / 100 | 100 / 100 | 100 / 100 |
| Product | Mobile / Desktop | 62 / 96 | 100 / 100 | 100 / 100 | 100 / 100 |
| Checkout | Mobile / Desktop | 75 / 99 | 100 / 100 | 100 / 100 | 69* / 69* |

\*Checkout is blocked from search engines in `robots.txt` on purpose, so this SEO score is expected.

Mobile scores use Lighthouse's simulated slow phone and vary by about ±5 points between runs.

## Remaining issues and recommendations (not changed)

These need a product decision or are larger changes, so they were left alone.

1. **Mobile speed.** The whole site is drawn by JavaScript in the browser, so on slow phones the first text appears late: home page LCP is about 7 s. Pre-rendering pages at build time, or server-side rendering, would fix this. Converting product PNGs to WebP would also help.
2. **Production settings.** Set `JWT_SECRET` and `RAZORPAY_WEBHOOK_SECRET` on Railway. If `JWT_SECRET` is not set, all customers will need to sign in once after this deploy.
3. **Unpaid orders hold stock forever.** Consider cancelling them automatically after a few hours.
4. **Shared limits.** The login limit and the live-visitor count are kept in server memory, so they reset on restart and are per-server. Behind Railway's proxy, also turn on Express `trust proxy` so the real customer IP is used.
5. **Reviews.** Anyone can post a review with no rate limit.
6. **Staff access.** Staff can download the customers CSV even though the customer list screen is admin-only.
7. **Scaling.** Admin stats and "frequently bought together" read every order. This is fine now but will slow down with thousands of orders.
8. Postman/Newman was not used. The Vitest API suite covers the same ground and runs automatically.
