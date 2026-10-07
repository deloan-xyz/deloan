// Site settings. Both are empty until the hosting and email provider are chosen.
window.DELOAN_SITE = {
  // Where the signup form POSTs JSON: {email, x, address, interests[], source, consentAt}.
  // Empty = preview mode: nothing is sent and the form says so.
  subscribeEndpoint: "",
  // A cookie-free analytics script (for example a self-hosted Plausible or
  // Umami), loaded only after the visitor accepts. Empty = no analytics.
  analyticsSrc: "",
  analyticsDomain: "deloan.xyz",
};
