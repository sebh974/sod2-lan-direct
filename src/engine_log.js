/*
 * engine_log.js — recopie des logs du moteur vers le lanceur (ajouté par le lanceur à la fin de host_listen.js et de
 * client_open.js). Actif seulement en mode Debug.
 *
 * Le jeu (version finale) n'écrit aucun fichier de log, même avec -ABSLOG= / -LOG= (essais du 2026-11-27). En revanche,
 * lancé avec « -log », il ouvre une console et y écrit ses lignes par kernel32!WriteConsoleW. On accroche cette
 * fonction : sans « -log » elle n'est jamais appelée, donc rien n'est capté (et rien n'est ralenti).
 * Les lignes sont regroupées et envoyées toutes les 500 ms (message ENGINE_LOG), avec un plafond pour ne pas noyer le
 * lanceur si le moteur est très bavard.
 */
(function () {
  var hooked = false, on = false, buf = [], dropped = 0;
  var MAX_BUF = 400, MAX_CHARS = 4096;

  function install() {
    if (hooked) return true;
    var fn = null;
    ['kernel32.dll', 'kernelbase.dll'].some(function (m) {
      try { fn = Process.getModuleByName(m).getExportByName('WriteConsoleW'); } catch (e) { fn = null; }
      return fn !== null;
    });
    if (fn === null) { send({ t: 'ENGINE_LOG_ERR', info: 'WriteConsoleW introuvable' }); return false; }
    Interceptor.attach(fn, {
      onEnter: function (args) {
        if (!on) return;
        var n = args[2].toInt32();
        if (n <= 0 || n > MAX_CHARS) return;
        if (buf.length >= MAX_BUF) { dropped++; return; }
        try { buf.push(args[1].readUtf16String(n)); } catch (e) {}
      }
    });
    setInterval(function () {
      if (buf.length === 0 && dropped === 0) return;
      var b = buf; buf = [];
      send({ t: 'ENGINE_LOG', lines: b, dropped: dropped });
      dropped = 0;
    }, 500);
    hooked = true;
    return true;
  }

  function englog(b) {
    if (b && !install()) return false;
    on = !!b;
    return on;
  }

  var previous = rpc.exports.setdebug;
  rpc.exports.setdebug = function (b) {
    var r = previous ? previous(b) : !!b;
    englog(!!b);
    return r;
  };
  rpc.exports.englog = englog;
  if (typeof DEBUG !== 'undefined' && DEBUG) englog(true);
})();
