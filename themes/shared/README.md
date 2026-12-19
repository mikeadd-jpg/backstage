# Shared theme files

Hand-pasted, like everything under `themes/`: nothing here is deployed from this repo and
the live themes are not edited from code. These files are the same for every store.

## `snippets/backstage-first-touch.liquid`

Remembers how a visitor first reached the store (the landing link's UTMs, the names of its
click ids, the referring site, the page) and, once Klaviyo knows who they are, records it
on their profile as a **First Touch** event. The Orders tab in Backstage reads it back for
each order, so an order that came from an email can still show the ad or search that
brought the customer in. Shopify alone cannot: it links an order only to the visits of the
30 days before it, on the same browser.

Nothing personal is stored or sent: no email, no name, no ids of the click, only their
names (`gclid`, `fbclid`...). The comment at the top of the file explains each step.

**Where it is installed.** Live on all three stores since 2026-12-16 (Wallspoke, Elder Emo,
PopPunks), put there through the theme API at the owner's request rather than pasted:
`snippets/backstage-first-touch.liquid` plus the render line before `</body>` in
`layout/theme.liquid`. Each store's layout as it was before is kept in the live theme as
`layout/theme.backup-2026-12-16.liquid`. A theme copy made before that date does not have
the script, so publishing one drops it; copies made from the live theme since then carry
it. The steps below are for a new store, or for putting it back.

**It does not wait for a Klaviyo form.** Wallspoke's signup popup is its own code
(`ws-signup-popup.js` calls Klaviyo's client API and then `klaviyo.identify`), so no
`klaviyoForms` event ever fires there. The script therefore asks Klaviyo again every few
seconds while a page is open (3s for two minutes, then 15s up to ten), which also covers a
saved map followed by an email click in the same browser.

**Install, once per store:**

1. Shopify admin, Online Store, Themes. Duplicate the live theme and open **Edit code** on
   the copy.
2. Under **Snippets**, add a new snippet named `backstage-first-touch` and paste the whole
   file into it.
3. Open `layout/theme.liquid` and, on the line before `</body>`, add:

   ```liquid
   {% render 'backstage-first-touch' %}
   ```

4. Preview the copy. In the browser console, `localStorage.getItem('bs_first_touch')`
   should show the visit with `"state":"anon"` a few seconds after the first page loads
   (or `"skip"` if that browser is already a known Klaviyo profile).
5. Publish the copy.

**Check it is working:** sign up through the store's popup in a private window, then look
at that profile in Klaviyo. Its activity should show a **First Touch** event within a
minute. The metric appears in Klaviyo the first time anyone sends it.

**What Backstage needs:** each brand's `<BRAND>_KLAVIYO_API_KEY` must include the
**Events: read** scope. Klaviyo does not let a key's scopes be edited, so that means a new
private key per account with the old scopes plus that one, swapped into Vercel. Until
then the Orders tab says the signup source is not connected and works as before.

**What it cannot do:** it starts from the day it is published. Subscribers who joined
before that have no First Touch, and neither does anyone who buys without ever becoming a
known Klaviyo profile in the browser they first arrived in.
