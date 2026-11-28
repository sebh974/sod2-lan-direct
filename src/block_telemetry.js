/*
 * block_telemetry.js — coupe la télémétrie et les rapports de plantage du jeu vers l'éditeur.
 * Ajouté par le lanceur à la fin de host_listen.js et de client_open.js, toujours actif.
 *
 * Le jeu envoie des événements à https://telemetry.undeadlabs.live/api (et des rapports à crashrpt.undeadlabs.live),
 * adresses en dur dans l'exe, par WinHTTP. On accroche winhttp!WinHttpConnect : si le serveur demandé appartient au
 * domaine bloqué, on remplace son nom par 127.0.0.1. La connexion échoue alors localement et le jeu suit son chemin
 * d'erreur habituel (celui qu'il prend déjà sans accès internet : simple avertissement dans ses logs).
 * WinHttpConnect est appelée rarement : un crochet JavaScript n'y coûte rien.
 *
 * Limite : ne couvre que ce qui part APRÈS l'injection (pas le démarrage du jeu avant « Héberger » / « Rejoindre »).
 */
(function () {
  var BLOCKED = ['undeadlabs.live'];
  var LOOPBACK = Memory.allocUtf16String('127.0.0.1');   // gardé en vie par la fermeture
  var hooked = false, count = 0, last = '', tries = 0;

  function install() {
    if (hooked) return true;
    var fn = null;
    try { fn = Process.getModuleByName('winhttp.dll').getExportByName('WinHttpConnect'); } catch (e) { fn = null; }
    if (fn === null) return false;
    Interceptor.attach(fn, {
      onEnter: function (args) {
        var host = '';
        try { host = (args[1].readUtf16String() || '').toLowerCase(); } catch (e) { return; }
        for (var i = 0; i < BLOCKED.length; i++) {
          if (host === BLOCKED[i] || host.slice(-BLOCKED[i].length - 1) === '.' + BLOCKED[i]) {
            args[1] = LOOPBACK;
            count++; last = host;
            if (count === 1) send({ t: 'TELEMETRY_BLOCKED', info: host + ' -> 127.0.0.1 (premier blocage ; les suivants ne sont plus signalés)' });
            return;
          }
        }
      }
    });
    hooked = true;
    return true;
  }

  // winhttp.dll peut ne pas être encore chargée au moment de l'injection : on réessaie quelques fois
  (function retry() {
    if (install()) return;
    if (++tries < 60) setTimeout(retry, 2000);
    else send({ t: 'TELEMETRY_ERR', info: 'winhttp.dll introuvable : télémétrie non bloquée' });
  })();

  rpc.exports.telemetry = function () { return { crochet: hooked, bloques: count, dernier: last }; };
})();
