// de.loan landing page: signup forms and the cookie choice. No framework.
(function () {
  var cfg = window.DELOAN_SITE || {};
  // The same checks as the signup service, so it never refuses what passed here.
  var EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
  var ADDR = /^g1[02-9ac-hj-np-z]{38}$/;
  var store = {
    get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } },
  };

  // ---- signup ----
  function note(form, text, bad) {
    var n = form.querySelector(".form-note");
    n.textContent = text;
    n.classList.toggle("bad", !!bad);
  }

  // Swap the form for a confirmation the visitor cannot miss, even on a phone
  // where the keyboard hides the small note under the button.
  function done(form, email) {
    var box = form.parentNode.querySelector(".form-done");
    box.querySelector("[data-done-email]").textContent = email;
    form.reset();
    form.hidden = true;
    box.hidden = false;
    if (document.activeElement) document.activeElement.blur();
    box.focus({ preventScroll: true });
    var still = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center" });
  }

  function collect(form) {
    var f = form.elements;
    var data = { email: (f.email.value || "").trim().toLowerCase(), source: form.dataset.form };
    if (f.company && f.company.value) data.company = f.company.value; // bots only
    if (f.address) data.address = (f.address.value || "").trim().toLowerCase();
    if (form.querySelectorAll) {
      data.topics = Array.prototype.map.call(form.querySelectorAll("input[name=topic]:checked"), function (i) { return i.value; });
    }
    return data;
  }

  function validate(form, data) {
    if (!EMAIL.test(data.email)) return "Please enter a valid email address.";
    if (data.address && !ADDR.test(data.address)) return "That gno.land address does not look right (g1 followed by 38 characters).";
    var consent = form.elements.consent;
    if (consent && !consent.checked) return "Please tick the box to agree to receive emails.";
    return "";
  }

  document.querySelectorAll("form[data-form]").forEach(function (form) {
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var data = collect(form);
      var err = validate(form, data);
      if (err) { note(form, err, true); return; }
      data.consentAt = new Date().toISOString();
      var btn = form.querySelector("button[type=submit]");
      if (!cfg.subscribeEndpoint) {
        done(form, data.email + " (preview: nothing was sent)");
        return;
      }
      btn.disabled = true;
      note(form, "Sending...");
      fetch(cfg.subscribeEndpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) })
        .then(function (r) {
          if (!r.ok) throw new Error(r.status);
          done(form, data.email);
        })
        .catch(function (err) {
          note(form, err.message === "429" ? "Too many tries from your connection. Please wait a minute, then try again."
            : "Something went wrong. Please try again in a moment.", true);
        })
        .then(function () { btn.disabled = false; });
    });
  });

  // ---- cookie choice ----
  var KEY = "deloan-consent";
  var bar = document.querySelector(".cookies");
  function loadAnalytics() {
    if (!cfg.analyticsSrc || document.getElementById("analytics")) return;
    var s = document.createElement("script");
    s.id = "analytics"; s.defer = true; s.src = cfg.analyticsSrc;
    s.setAttribute("data-domain", cfg.analyticsDomain || location.hostname);
    document.head.appendChild(s);
  }
  function apply(choice) {
    store.set(KEY, choice + "|" + new Date().toISOString().slice(0, 10));
    bar.hidden = true;
    if (choice === "accept") loadAnalytics();
  }
  var saved = (store.get(KEY) || "").split("|")[0];
  if (saved === "accept") loadAnalytics();
  if (!saved) setTimeout(function () { bar.hidden = false; }, 600);
  bar.querySelectorAll("[data-cookie]").forEach(function (b) {
    b.addEventListener("click", function () { apply(b.dataset.cookie); });
  });
  document.querySelectorAll("[data-cookie-settings]").forEach(function (b) {
    b.addEventListener("click", function () { bar.hidden = false; });
  });
})();
