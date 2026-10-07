// Site settings. Both are empty until the hosting and email provider are chosen.
window.DELOAN_SITE = {
  // Where the signup form POSTs JSON: {email, x, address, interests[], source, consentAt}.
  // Empty = preview mode: nothing is sent and the form says so.
  // On the real site (Cloudflare Pages) this is the Pages Function in
  // functions/api/subscribe.js; anywhere else the form stays in preview mode.
  subscribeEndpoint: /(^|\.)deloan\.xyz$|\.pages\.dev$/.test(location.hostname) ? "/api/subscribe" : "",
  // A cookie-free analytics script (for example a self-hosted Plausible or
  // Umami), loaded only after the visitor accepts. Empty = no analytics.
  analyticsSrc: "",
  analyticsDomain: "deloan.xyz",
};
