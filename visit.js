/* Monerem visit counter: counts visits to public pages and remembers where a visitor first came from
   (for example ?utm_source=instagram on the Instagram bio link), so sign-ups can be traced to each platform.
   Stores no name, email or IP address: only the page, the referring site, the utm tags and a random id kept in this browser.
   Admin browsers (set after an admin logs in to the app) and "Do Not Track" browsers are never counted. */
(function () {
  var API = "https://qytsgfjyiybxucxtbcne.supabase.co/rest/v1/site_visits";
  var KEY = "sb_publishable_Sp2syhCiuMZvNIssD9lpPA_1W3xZ2su";
  var SRC_DAYS = 30;
  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function clip(s, n) { s = String(s || "").trim().toLowerCase().replace(/[^a-z0-9._\-+ ]/g, "").slice(0, n); return s || null; }

  var q = new URLSearchParams(location.search);
  var tag = { s: clip(q.get("utm_source"), 60), m: clip(q.get("utm_medium"), 60), c: clip(q.get("utm_campaign"), 80) };
  // refer friends: monerem.com/?ref=CODE. Remember the newest friend's link for 60 days so the sign-up can be credited to them
  var fr = (q.get("ref") || "").trim().toUpperCase();
  if (/^[A-Z0-9]{5,12}$/.test(fr)) { set("mon_ref", JSON.stringify({ c: fr, t: Date.now() })); if (!tag.s) tag.s = "friend-link"; }
  window.MoneremRef = function () { try { var x = JSON.parse(get("mon_ref") || "null"); return x && Date.now() - (x.t || 0) <= 60 * 864e5 ? x.c : null; } catch (e) { return null; } };
  var ref = null;
  try { if (document.referrer) { var h = new URL(document.referrer).hostname.replace(/^www\./, ""); if (!/(^|\.)monerem\.com$/.test(h)) ref = h.slice(0, 120); } } catch (e) {}

  // first-touch source, kept 30 days: a tagged link wins; otherwise another site that sent them here
  var saved = null; try { saved = JSON.parse(get("mon_src") || "null"); } catch (e) {}
  if (saved && Date.now() - (saved.t || 0) > SRC_DAYS * 864e5) saved = null;
  if (!saved && (tag.s || ref)) { saved = { s: tag.s || ref, m: tag.m || (tag.s ? null : "referral"), c: tag.c, t: Date.now() }; set("mon_src", JSON.stringify(saved)); }
  window.MoneremSource = function () { try { var x = JSON.parse(get("mon_src") || "null"); return x && Date.now() - (x.t || 0) <= SRC_DAYS * 864e5 ? x : null; } catch (e) { return null; } };

  // last step before a sign-up, kept 30 days next to the first source: the calculator's button or the link in the emailed plan
  window.MoneremStep = function (s) { set("mon_last", JSON.stringify({ s: s, t: Date.now() })); };
  if (tag.m === "email" && tag.c === "my-plan") window.MoneremStep("plan-email");
  window.MoneremLast = function () { try { var x = JSON.parse(get("mon_last") || "null"); return x && Date.now() - (x.t || 0) <= SRC_DAYS * 864e5 ? x.s : null; } catch (e) { return null; } };

  if (get("mon_noTrack") === "1" || navigator.doNotTrack === "1" || window.doNotTrack === "1") return;
  if (!/^(monerem\.com|www\.monerem\.com|dabbst1\.github\.io)$/.test(location.hostname)) return;   // never count local testing

  var id = get("mon_vid");
  if (!id || id.length < 8) { id = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/-/g, "").slice(0, 32); set("mon_vid", id); }
  var page = (location.pathname.replace(/\/+$/, "").replace(/\.html$/, "").split("/").pop() || "home").slice(0, 120);
  var w = Math.min(screen.width || 0, screen.height || 0);
  var device = /iPad|Tablet/i.test(navigator.userAgent) || (w >= 600 && /Android/i.test(navigator.userAgent)) ? "tablet" : /Mobi|iPhone|Android/i.test(navigator.userAgent) ? "phone" : "computer";

  var body = JSON.stringify({ page: page, referrer_host: ref, utm_source: tag.s, utm_medium: tag.m, utm_campaign: tag.c, visitor: id, device: device });
  try {
    fetch(API, { method: "POST", keepalive: true, headers: { apikey: KEY, "Content-Type": "application/json", Prefer: "return=minimal" }, body: body }).catch(function () {});
  } catch (e) {}
})();
