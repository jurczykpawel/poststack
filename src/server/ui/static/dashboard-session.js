(function () {
  try { window.localStorage.removeItem("htmx-history-cache"); } catch { /* Storage may be disabled. */ }
  window.addEventListener("pagehide", function () {
    document.documentElement.style.visibility = "hidden";
  });
  window.addEventListener("pageshow", function (event) {
    document.documentElement.style.visibility = "";
    if (event.persisted) window.location.reload();
  });

  // Every write from this page names the account it was rendered for (see page-account.ts).
  var send = window.fetch;
  function account() { return window.document.querySelector?.('meta[name="ps-account"]')?.content; }
  function withAccount(address) {
    var url = new window.URL(address, window.location.href);
    url.searchParams.set("ps_account", account());
    return url.pathname + url.search + url.hash;
  }
  function refuse() {
    var dialog = document.getElementById("ps-account-changed");
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = "ps-account-changed";
      dialog.className = "confirm-overlay";
      dialog.setAttribute("role", "alertdialog");
      dialog.setAttribute("aria-labelledby", "ps-account-title");
      dialog.setAttribute("aria-describedby", "ps-account-body");
      dialog.innerHTML = '<div class="confirm-card"><h2 class="confirm-title" id="ps-account-title">Different account signed in</h2>' +
        '<p class="confirm-body" id="ps-account-body">A different account is now signed in in this browser. Nothing was saved.</p>' +
        '<div class="confirm-acts"><button type="button" class="btn btn-ghost btn-md">Close</button>' +
        '<button type="button" class="btn btn-primary btn-md" autofocus>Reload page</button></div></div>';
      var buttons = dialog.querySelectorAll("button");
      buttons[0].onclick = function () { dialog.close(); };
      buttons[1].onclick = function () { window.location.replace(window.location.pathname + window.location.search); };
      document.body.append(dialog);
    }
    if (!dialog.open) dialog.showModal();
  }
  window.fetch = async function (input, init) {
    var method = init?.method || input?.method || "GET";
    if (!/^(get|head)$/i.test(method) && account() && new window.URL(input.url || input, window.location.href).origin === window.location.origin) {
      var headers = new window.Headers(init?.headers || input.headers);
      headers.set("X-PS-Account", account());
      init = Object.assign({}, init, { headers: headers });
    }
    var response = await send.call(window, input, init);
    if (response.headers.get("X-PS-Account-Changed")) refuse();
    return response;
  };
  // A navigation would lose what was typed, so ask first; offline it goes ahead and fails as before.
  function ifSameAccount(proceed, refused) {
    window.fetch("/session/check", { method: "POST" })
      .then(function (r) { if (r.headers.get("X-PS-Account-Changed")) refused?.(); else proceed(); }, proceed);
  }
  window.addEventListener("htmx:configRequest", function (event) {
    if (event.detail.verb !== "get" && account()) event.detail.headers["X-PS-Account"] = account();
  });
  window.addEventListener("htmx:beforeOnLoad", function (event) {
    if (!event.detail.xhr.getResponseHeader("X-PS-Account-Changed")) return;
    event.preventDefault();
    refuse();
  });
  // Plain forms. htmx and cancelled submits have already prevented the event by now.
  window.addEventListener("submit", function (event) {
    var form = event.target, submitter = event.submitter;
    if (event.defaultPrevented || !account() || form.getAttribute("method")?.toLowerCase() !== "post") return;
    event.preventDefault();
    if (form.psChecking) return;
    form.psChecking = true;
    ifSameAccount(function () {
      form.psChecking = false;
      form.setAttribute("action", withAccount(form.getAttribute("action") || window.location.href));
      if (submitter?.name) form.append(Object.assign(document.createElement("input"), { type: "hidden", name: submitter.name, value: submitter.value }));
      window.HTMLFormElement.prototype.submit.call(form);
    }, function () { form.psChecking = false; });
  });
  // Links that start connecting a channel.
  ["click", "auxclick", "contextmenu"].forEach(function (type) {
    window.addEventListener(type, function (event) {
      var link = event.target.closest?.('a[href^="/api/oauth/"]');
      if (!link || event.defaultPrevented || !account()) return;
      link.setAttribute("href", withAccount(link.getAttribute("href")));
      if (type !== "click" || event.button || event.metaKey || event.ctrlKey || event.shiftKey || link.target) return;
      event.preventDefault();
      ifSameAccount(function () { window.location.assign(link.href); });
    });
  });
})();
