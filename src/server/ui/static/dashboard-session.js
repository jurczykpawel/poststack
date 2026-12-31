(function () {
  try { window.localStorage.removeItem("htmx-history-cache"); } catch { /* Storage may be disabled. */ }
  window.addEventListener("pagehide", function () {
    document.documentElement.style.visibility = "hidden";
  });
  window.addEventListener("pageshow", function (event) {
    document.documentElement.style.visibility = "";
    if (event.persisted) window.location.reload();
  });

  // Every request from this page's scripts names the account it was rendered for (see page-account.ts).
  var send = window.fetch;
  function account() { return window.document.querySelector?.('meta[name="ps-account"]')?.content; }
  function withAccount(address) {
    var url = new window.URL(address, window.location.href);
    url.searchParams.set("ps_account", account());
    return url.pathname + url.search + url.hash;
  }
  function reload() { window.location.replace(window.location.pathname + window.location.search); }
  // A history entry remembers who it was shown to. Shown to someone else, the browser would put back
  // what was typed there, so parsing stops and the page is loaded afresh.
  var history = window.history;
  if (history && account()) {
    if ((history.state?.psAccount || account()) !== account()) {
      window.stop();
      // Loading the same address again keeps the entry's state, so the old mark goes first.
      history.replaceState(null, "");
      reload();
    } else {
      // Keep the mark when htmx or a page rewrites the entry, and put it on in-page anchor entries.
      ["pushState", "replaceState"].forEach(function (name) {
        var write = history[name];
        history[name] = function (state, title, url) { write.call(history, Object.assign({}, state, { psAccount: account() }), title, url); };
      });
      var mark = function () { history.replaceState(history.state, ""); };
      window.addEventListener("hashchange", mark);
      window.addEventListener("popstate", mark);
      mark();

      // The reply field arrives after native form restoration, in the thread fragment.
      if (window.location.pathname === "/inbox") {
        var field = function () { return document.querySelector('#thread textarea[id^="reply-text-"]'); };
        // A Send response replaces the reply box. Ignore it if another thread is open.
        window.addEventListener("htmx:beforeSwap", function (event) {
          var request = event.detail.requestConfig;
          if (event.target.id !== "thread" || !request?.elt?.matches("form.reply-bar")) return;
          var reply = field(), sent = request.formData.get("text");
          if (!reply || reply.id !== request.elt.elements.text.id) {
            event.detail.shouldSwap = false;
            var answer = new window.DOMParser().parseFromString(event.detail.serverResponse || "", "text/html");
            var failure = answer.querySelector(".notice-err"), to = answer.querySelector(".th-nm");
            if (failure && to) {
              failure.setAttribute("role", "alert");
              failure.append(" Unsent reply to " + to.textContent + ": " + sent);
              event.target.prepend(failure);
            }
            return;
          }
          if (reply.value === sent || !event.detail.shouldSwap) return;
          var start = reply.selectionStart, end = reply.selectionEnd, direction = reply.selectionDirection;
          var focused = document.activeElement === reply;
          event.target.addEventListener("htmx:afterSwap", function () {
            var next = field();
            if (next?.id !== reply.id) {
              // The composer locked meanwhile: keep what was typed readable.
              var locked = document.querySelector("#thread .reply-locked textarea");
              if (!locked) return;
              locked.value = [locked.value, reply.value].filter(Boolean).join("\n\n");
              locked.readOnly = true;
              locked.disabled = false;
              return;
            }
            next.value = reply.value;
            if (focused) {
              next.focus();
              next.setSelectionRange(start, end, direction);
            }
            var error = document.getElementById("reply-error");
            if (error) error.append(" Unsent reply: " + sent);
          }, { once: true });
        });
        window.addEventListener("pagehide", function () {
          var reply = field();
          if (!reply) return;
          var state = { ...history.state };
          if (reply.value) state.psReply = { id: reply.id, text: reply.value };
          else delete state.psReply;
          history.replaceState(state, "");
        });
        window.addEventListener("htmx:afterSwap", function (event) {
          if (event.target.id !== "thread" || !history.state?.psReply) return;
          var { psReply, ...state } = history.state;
          history.replaceState(state, "");
          var reply = field();
          if (reply?.id === psReply.id && !reply.value) reply.value = psReply.text;
        });
      }
    }
  }
  var notices = {
    account: ["X-PS-Account-Changed", "Different account signed in", "A different account is now signed in in this browser. Nothing was saved.",
      "Reload page", reload],
    session: ["X-PS-Session-Expired", "Your session has expired", "Nothing was saved. Sign in again in a new tab, then come back and save.",
      "Sign in", function (dialog) { dialog.close(); window.open("/login", "_blank", "noopener"); }],
  };
  // A refused read saved nothing to begin with. Refreshes nobody asked for get one notice per page.
  var noticed = false;
  function show(kind, read, unasked) {
    if (unasked && noticed) return;
    noticed = true;
    var notice = notices[kind], id = "ps-refused-" + kind + (read ? "-read" : ""), dialog = document.getElementById(id);
    if (!dialog) {
      dialog = document.createElement("dialog");
      dialog.id = id;
      dialog.className = "confirm-overlay";
      dialog.setAttribute("role", "alertdialog");
      dialog.setAttribute("aria-labelledby", id + "-title");
      dialog.setAttribute("aria-describedby", id + "-body");
      dialog.innerHTML = '<div class="confirm-card"><h2 class="confirm-title" id="' + id + '-title">' + notice[1] + '</h2>' +
        '<p class="confirm-body" id="' + id + '-body">' + (read ? notice[2].replace(" Nothing was saved.", "") : notice[2]) + '</p>' +
        '<div class="confirm-acts"><button type="button" class="btn btn-ghost btn-md">Close</button>' +
        '<button type="button" class="btn btn-primary btn-md">' + notice[3] + '</button></div></div>';
      var buttons = dialog.querySelectorAll("button");
      buttons[kind === "account" ? 0 : 1].autofocus = true;
      buttons[0].onclick = function () { dialog.close(); };
      buttons[1].onclick = function () { notice[4](dialog); };
      document.body.append(dialog);
    }
    if (!dialog.open) dialog.showModal();
  }
  // Which notice, if any, the server's answer asks for.
  function refusal(header) { return Object.keys(notices).find(function (kind) { return header(notices[kind][0]); }); }
  async function request(input, init) {
    var method = init?.method || input?.method || "GET";
    if (account() && new window.URL(input.url || input, window.location.href).origin === window.location.origin) {
      var headers = new window.Headers(init?.headers || input.headers);
      headers.set("X-PS-Account", account());
      init = Object.assign({}, init, { headers: headers });
    }
    return send.call(window, input, init);
  }
  window.fetch = async function (input, init) {
    var response = await request(input, init);
    var kind = refusal(function (name) { return response.headers.get(name); });
    if (kind) show(kind, /^(get|head)$/i.test(init?.method || input?.method || "GET"));
    return response;
  };
  // An upload that stops moving is given up: a proxy can refuse a large file at once, and the browser
  // then neither sends the rest nor passes the answer on.
  window.psUpload = function (address, file, type) {
    return new Promise(function (resolve, reject) {
      var xhr = new window.XMLHttpRequest(), size = Math.ceil(file.size / 1048576) + " MB", timer, stalled = false;
      var refused = new Error("The upload was stopped before it reached " + document.body.dataset.brandName + " (" + size + "). A proxy in front of it may accept smaller files only, for example up to 100 MB on Cloudflare.");
      function watch() { window.clearTimeout(timer); timer = window.setTimeout(function () { stalled = true; xhr.abort(); }, 30000); }
      xhr.open("POST", address);
      xhr.setRequestHeader("Content-Type", type);
      if (account()) xhr.setRequestHeader("X-PS-Account", account());
      xhr.upload.onprogress = watch;
      xhr.upload.onload = function () { window.clearTimeout(timer); };
      xhr.onloadend = function () {
        window.clearTimeout(timer);
        if (stalled) return reject(refused);
        var kind = refusal(function (name) { return xhr.getResponseHeader(name); }), body = null;
        if (kind) show(kind);
        try { body = JSON.parse(xhr.responseText); } catch { /* A proxy answers with its own page. */ }
        if (xhr.status >= 200 && xhr.status < 300 && body?.data) return resolve(body.data);
        if (xhr.status === 413 && !body?.error) return reject(refused);
        reject(new Error(body?.error?.message || (xhr.status ? "Upload failed (" + xhr.status + ")." : "Upload failed. Check your connection and try again.")));
      };
      watch();
      xhr.send(file);
    });
  };
  // A navigation would lose what was typed, so ask first; offline it goes ahead and fails as before.
  // A clicked link with no session goes ahead too, to the sign-in page.
  function ifSameAccount(proceed, refused, link) {
    request("/session/check", { method: "POST" }).then(function (r) {
      var kind = refusal(function (name) { return r.headers.get(name); });
      if (!kind || (link && kind === "session")) return proceed();
      show(kind);
      refused?.();
    }, proceed);
  }
  window.addEventListener("htmx:configRequest", function (event) {
    if (account()) event.detail.headers["X-PS-Account"] = account();
  });
  window.addEventListener("htmx:beforeOnLoad", function (event) {
    var xhr = event.detail.xhr, config = event.detail.requestConfig;
    var kind = refusal(function (name) { return xhr.getResponseHeader(name); });
    // A refresh nobody asked for must not take the page, and what is typed in it, to the sign-in page.
    var background = config?.verb === "get" && !/^(click|submit|change|input)$/.test(config.triggeringEvent?.type) &&
      xhr.getResponseHeader("HX-Redirect") === "/login";
    if (kind || background) event.preventDefault();
    // htmx.ajax() and a control's own trigger act for the person; sse, load and revealed do not.
    if (kind) show(kind, config?.verb === "get", config?.verb === "get" && config.elt?.hasAttribute("hx-trigger") &&
      !/^(click|submit|change|input|reload-models|htmx:historyRestore)$/.test(config.triggeringEvent?.type));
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
    }, function () { form.psChecking = false; form.dispatchEvent(new window.CustomEvent("ps:not-sent")); });
  });
  // Links that start connecting a channel.
  ["click", "auxclick", "contextmenu"].forEach(function (type) {
    window.addEventListener(type, function (event) {
      var link = event.target.closest?.('a[href^="/api/oauth/"]');
      if (!link || event.defaultPrevented || !account()) return;
      link.setAttribute("href", withAccount(link.getAttribute("href")));
      if (type !== "click" || event.button || event.metaKey || event.ctrlKey || event.shiftKey || link.target) return;
      event.preventDefault();
      ifSameAccount(function () { window.location.assign(link.href); }, undefined, true);
    });
  });
})();
