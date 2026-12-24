/* A native document transition may be skipped while navigating or changing opt-in state.
   Its ready promise then rejects even though the new document loads successfully. */
(function () {
  function observeTransition(event) {
    if (event.viewTransition) event.viewTransition.ready.catch(function () {});
  }
  /* Chromium may skip a transition before pagereveal and still reject its ready promise. */
  function handleUnobservedSkip(event) {
    var reason = event.reason;
    if (reason && ((reason.name === "AbortError" && reason.message === "Transition was skipped") ||
        (reason.name === "InvalidStateError" && reason.message === "Transition was aborted because of invalid state. ViewTransition opt-in disabled"))) {
      event.preventDefault();
    }
  }
  window.addEventListener("pageswap", observeTransition);
  window.addEventListener("pagereveal", observeTransition);
  window.addEventListener("unhandledrejection", handleUnobservedSkip);
})();
