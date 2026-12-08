// Site settings.
window.DELOAN_SITE = {
  // Where the signup form POSTs JSON: {email, address, topics[], source, consentAt}:
  // /api/subscribe on deloan.xyz (site/server/signup.py behind nginx) and on a
  // Pages copy (functions/api/subscribe.js). Anywhere else it is empty: preview
  // mode, nothing is sent and the form says so.
  subscribeEndpoint: /(^|\.)deloan\.xyz$|\.pages\.dev$/.test(location.hostname) ? "/api/subscribe" : "",
  // A cookie-free visit counter, loaded only after the visitor accepts.
  // Empty: none. Name it in privacy.html before setting it.
  analyticsSrc: "",
  analyticsDomain: "deloan.xyz",
};
