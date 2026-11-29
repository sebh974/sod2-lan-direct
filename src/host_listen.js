/*
 * host_listen.js : côté hôte. Fait écouter une partie solo sur le réseau, sans passer par le menu multijoueur.
 * 1) Transport : redirige UDaytonNetDriver::GetSocketSubsystem vers les sockets Windows, InitConnectionClass vers
 *    UIpConnection, et force le contrôle PreLogin à « accepté » (chaque point est protégé par une garde d'octets).
 * 2) Localise le UWorld courant (vtable RVA 0x3bd6cd8) en parcourant GEngine (global RVA 0x4724520).
 * 3) Quand une partie solo est stable (carte /Game/maps/..., NetDriver nul) : Port=7777 puis UWorld::Listen(World, &URL).
 * Exe de référence : Steam v38.2, SHA-256 EBF0A73E164BAA70… Tout se fait en mémoire, rien n'est écrit sur le disque.
 */
'use strict';

var mod = (function () {
  try { return Process.getModuleByName('StateOfDecay2-Win64-Shipping.exe'); } catch (e) {}
  try { if (Process.mainModule) return Process.mainModule; } catch (e) {}
  var ms = Process.enumerateModules();
  for (var i = 0; i < ms.length; i++) { if (ms[i].name.toLowerCase().indexOf('stateofdecay') >= 0) return ms[i]; }
  return ms[0];
})();
var base = mod.base, end = base.add(mod.size);
function ts() { return new Date().toISOString().substr(11, 12); }
function inModule(p) { try { return !p.isNull() && p.compare(base) >= 0 && p.compare(end) < 0; } catch (e) { return false; } }
function readable(p) { try { p.readU8(); return true; } catch (e) { return false; } }
function hex(addr, n) {
  return Array.prototype.map.call(new Uint8Array(addr.readByteArray(n)),
    function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
}
function readFString(p) {
  try {
    var d = p.readPointer(), num = p.add(8).readS32(), max = p.add(12).readS32();
    if (d.isNull() || num <= 0 || num > 2048 || max < num || max > 65536) return null;
    var s = d.readUtf16String(num - 1);
    return (s && /^[\x20-\x7e]+$/.test(s)) ? s : null;
  } catch (e) { return null; }
}

var DEBUG = true;            // false (lanceur, case Debug décochée) : messages réduits
function bt(ctx) {
  try { return Thread.backtrace(ctx, Backtracer.ACCURATE).slice(0, 12).map(function (p) {
    return inModule(p) ? 'exe+0x' + p.sub(base).toString(16) : p.toString(); }).join(' < '); }
  catch (e) { return 'bt_exc ' + e; }
}
var SIG = {
  daytonGSS:  [0x024ccd0, '40534883ec20488b0533d22f'],
  baseGSS:    [0x2a945a0, '4883ec2833c0488d4c243848'],
  daytonICC:  [0x024efa0, '40534883ec20488bd9488d15'],
  baseICC:    [0x1e2ca70, '40534883ec304883b9c80000'],
  preLogin:   [0x3ebdd6, '84c00f85ff000000'],
  netFailure: [0x040e490, '48896c242057415641574883ec604533'],
  listen:     [0x20b1540, '48895c2410488974241848897c242055'],
  sessDiff:   [0x4218b0,  '48895c24105556574883ec60488b0133'],   // UDaytonGameInstance::TryGetSessionGameDifficulty
  sessMode:   [0x421a50,  '405356574883ec60c6020033f6488b01'],   // UDaytonGameInstance::TryGetSessionGamePlayMode
  assertFail: [0x10ed2b0, '4c894c24205355564156b868290000e8'],   // check()/ensure fatal
  setPause:   [0x1f2a360, '40564883ec704889ac249800']             // APlayerController::SetPause(bool, FCanUnpause)
};
var ok = true, already = false, A = {};
var findWorldRef = null;     // posé plus bas (findWorld est local au bloc principal), utilisé par les RPC
Object.keys(SIG).forEach(function (k) {
  var a = base.add(SIG[k][0]), got = hex(a, SIG[k][1].length / 2);
  A[k] = a;
  if (got !== SIG[k][1]) {
    ok = false;
    if (got.indexOf('e9') === 0 || got.indexOf('ff25') === 0) already = true;   // saut posé = notre propre patch d'une injection précédente
    send({ t: 'GUARD_FAIL', info: k + ' ' + got + ' != ' + SIG[k][1] });
  }
});

if (!ok) { send({ t: 'ABORT', info: already ? 'deja_patche : jeu déjà préparé par une injection précédente' : 'binaire inattendu : rien posé' }); }
else {
  var pWinSS = base.add(0x463b248);
  var GENGINE = base.add(0x4724520);
  var VT = base.add(0x3bd6cd8);
  var FURL_OFF = 0x6d0, NETDRIVER_OFF = 0x38, PORT_OFF = 0x20, MAP_OFF = 0x28;

  // --- 1) transport ---
  var baseGSSfn = new NativeFunction(A.baseGSS, 'pointer', ['pointer']);
  var baseICCfn = new NativeFunction(A.baseICC, 'bool', ['pointer']);
  Interceptor.replace(A.daytonGSS, new NativeCallback(function (self) {
    var ss = pWinSS.readPointer();
    return ss.isNull() ? baseGSSfn(self) : ss;
  }, 'pointer', ['pointer']));
  Interceptor.replace(A.daytonICC, new NativeCallback(function (self) {
    return baseICCfn(self);
  }, 'bool', ['pointer']));
  Memory.patchCode(A.preLogin, 8, function (code) {
    code.writeByteArray([0xE9, 0x02, 0x01, 0x00, 0x00, 0x90, 0x90, 0x90]);  // jne -> jmp +0x102 (accepte)
  });
  var FAIL = ['NetDriverAlreadyExists','NetDriverCreateFailure','NetDriverListenFailure','ConnectionLost','ConnectionTimeout',
              'FailureReceived','OutdatedClient','OutdatedServer','PendingConnectionFailure','NetGuidMismatch','NetChecksumMismatch'];
  var NFRATE = {};
  Interceptor.attach(A.netFailure, {
    onEnter: function (args) {
      var type = args[3].toInt32() & 0xff, msg = '';
      try { var d = args[4].readPointer(), n = args[4].add(8).readS32(); if (!d.isNull() && n > 0) msg = d.readUtf16String(n - 1); } catch (e) {}
      var k = 'NF' + type, now = Date.now(), r = NFRATE[k] || (NFRATE[k] = { t: 0, n: 0 });
      r.n++;
      if (now - r.t < 10000) return;
      var extra = r.n > 1 ? ' (x' + r.n + ')' : '';
      r.t = now; r.n = 0;
      send({ t: 'NET_FAILURE', time: ts(), info: (FAIL[type] || type) + ' : "' + msg + '"' + extra + (DEBUG ? ' | pile: ' + bt(this.context) : '') });
    }
  });
  send({ t: 'PATCH_OK', info: 'transport redirigé (Windows sockets + IpConnection) + PreLogin accepté' });
  // session en ligne absente offline (mêmes protections que le client) : lectures de réglages de session -> TOptional vide
  var STUBN = {};
  ['sessDiff', 'sessMode'].forEach(function (k) {
    Interceptor.replace(A[k], new NativeCallback(function (self, out) {
      try { out.writeU8(0); } catch (e) {}
      STUBN[k] = (STUBN[k] || 0) + 1;
      if (STUBN[k] === 1) send({ t: 'SESSION_STUB', time: ts(), info: k + ' -> TOptional vide (1er appel)' });
      return out;
    }, 'pointer', ['pointer', 'pointer']));
  });
  Interceptor.attach(A.assertFail, {
    onEnter: function (args) {
      var e = '', f = '', m = '';
      try { e = args[0].readAnsiString(200); } catch (x) {}
      try { f = args[1].readAnsiString(200); } catch (x) {}
      try { m = args[3].readUtf16String(200); } catch (x) {}
      send({ t: 'ASSERT', time: ts(), info: 'expr="' + e + '" ' + f + ':' + args[2].toInt32() + ' msg="' + m + '" | pile: ' + bt(this.context) });
    }
  });

  // pause bloquée une fois l'écoute ouverte : SOD2 ne met pas en pause en co-op (DaytonPlayerController::UpdatePause
  // 0x2625c0 teste « multijoueur » 0x4123f0), mais notre hôte reste une session solo pour lui -> Échap figeait les invités
  var listening = false, pauseN = 0;
  Interceptor.attach(A.setPause, {
    onEnter: function (args) {
      if (!listening || (args[1].toInt32() & 0xff) === 0) return;
      args[1] = ptr(0);
      if (++pauseN === 1) send({ t: 'PAUSE_BLOCKED', time: ts(), info: 'pause demandée -> refusée (co-op : le monde continue)' });
    }
  });

  // --- 2) localiser le World ---
  function findWorld() {
    var geng; try { geng = GENGINE.readPointer(); } catch (e) { return null; }
    if (geng.isNull() || !readable(geng)) return null;
    for (var off = 0; off < 0x9000; off += 8) {
      var p1; try { p1 = geng.add(off).readPointer(); } catch (e) { continue; }
      if (p1.isNull() || !readable(p1)) continue;
      var vt1; try { vt1 = p1.readPointer(); } catch (e) { continue; }
      if (vt1.equals(VT)) { fwPath = [off, -1]; return p1; }
      if (!inModule(vt1)) continue;
      for (var o2 = 0; o2 < 0x1200; o2 += 8) {
        var p2; try { p2 = p1.add(o2).readPointer(); } catch (e) { break; }
        if (p2.isNull() || !readable(p2)) continue;
        var vt2; try { vt2 = p2.readPointer(); } catch (e) { continue; }
        if (vt2.equals(VT)) { fwPath = [off, o2]; return p2; }
      }
    }
    return null;
  }
  // Le balayage complet de GEngine coûte cher et bloque le moteur JavaScript : pendant ce temps, tout crochet JS appelé
  // par le jeu (stubs de session, à chaque image) attend -> micro-gels de l'hôte. On mémorise donc le chemin trouvé
  // (2 lectures de pointeur) et on ne rebalaye que s'il ne mène plus à un UWorld.
  var fwPath = null;
  function findWorldFast() {
    if (fwPath) {
      try {
        var p = GENGINE.readPointer().add(fwPath[0]).readPointer();
        if (fwPath[1] >= 0) p = p.add(fwPath[1]).readPointer();
        if (!p.isNull() && p.readPointer().equals(VT)) return p;
      } catch (e) {}
      fwPath = null;
    }
    return findWorld();
  }
  findWorldRef = findWorldFast;

  // --- 3) déclenchement de l'écoute, une seule fois, sur partie solo stable ---
  var done = false, stable = 0;
  var listenFn = new NativeFunction(A.listen, 'bool', ['pointer', 'pointer']);
  function tick() {
    if (done) return;
    var world = findWorldFast();
    if (!world) { send({ t: 'WAIT', time: ts(), info: 'World introuvable' }); return; }
    var map = readFString(world.add(FURL_OFF + MAP_OFF));
    var nd = world.add(NETDRIVER_OFF).readPointer();
    if (DEBUG) send({ t: 'STATE', time: ts(), info: 'World=' + world + ' map="' + (map || '?') + '" NetDriver=' + nd });
    if (!map || map.indexOf('/Game/maps/') < 0 || /front_?end/i.test(map)) { stable = 0; return; }
    if (!nd.isNull()) { send({ t: 'INFO', time: ts(), info: 'NetDriver déjà présent, on ne relance pas' }); done = true; return; }
    stable++;
    if (stable < 2) return;  // 2 passages consécutifs stables avant d'agir
    // Port = 7777
    try { world.add(FURL_OFF + PORT_OFF).writeS32(7777); } catch (e) {}
    send({ t: 'CALL_LISTEN', time: ts(), info: 'UWorld::Listen(World=' + world + ', FURL=' + world.add(FURL_OFF) + ') port=7777' });
    var r;
    try { r = listenFn(world, world.add(FURL_OFF)); }
    catch (e) { send({ t: 'LISTEN_EXC', time: ts(), info: '' + e }); done = true; return; }
    var nd2 = world.add(NETDRIVER_OFF).readPointer();
    var vtinfo = '';
    try { if (!nd2.isNull()) { var v = nd2.readPointer(); vtinfo = ' driver_vtable_rva=0x' + v.sub(base).toString(16); } } catch (e) {}
    send({ t: 'LISTEN_DONE', time: ts(), info: 'ret=' + r + ' NetDriver(avant=null)->' + nd2 + vtinfo });
    if (r && !nd2.isNull()) listening = true;
    done = true;
  }
  setInterval(tick, 3000);
  send({ t: 'READY', time: ts(), info: 'host_listen.js actif (auto-listen), base=' + base });
}

// --- OPTIONS EXPÉRIMENTALES (désactivées par défaut, rien n'est posé tant qu'une RPC ne les demande pas) ---
// Laisse : UTetherComponent::BeginPlay (0x701370) range le UTetherManager du GameMode en this+0x118 (écriture à 0x7013fa,
//   rdi = manager). rdi forcé à 0 = chemin prévu par le jeu « pas de tether manager » -> l'invité n'est pas enregistré.
//   N'agit que sur les composants créés APRÈS activation (activer avant l'arrivée des invités).
// Monde vivant : UWorldComposition::UpdateStreamingState (0x20be430) teste l'octet this+0x60 (à 0x20be5d9) :
//   0 = tuiles chargées autour des joueurs LOCAUX seulement ; != 0 = autour de tous les PlayerControllers (World+0x188).
// Garde-fous de la laisse (v5f) : deux fonctions de UTetherComponent lisent this+0x118 sans tester le nul et plantent
//   l'hôte quand la laisse est coupée (plantage du 29/11 : commande radio « Unstuck » d'un invité, lecture de 0xf8 à 0x700558).
//   0x700500 (appelée 3 fois par la recherche de point de déblocage 0x6808xx) : 1 = point accepté -> renvoie 1.
//   0x7004e0 (rayon de la laisse, lu à 0x680ca6) : renvoie TETHER_FREE_RADIUS (pas de contrainte).
var OPT = {
  tetherStore: [0x7013fa,  '4889bb180100004885ff7544'],
  tetherPtOk:  [0x700500,  '48895c2408574883ec30488bda488bf9'],
  tetherRad:   [0x7004e0,  '488b8118010000f30f1080f8000000f3'],
  streamTest:  [0x20be5d9, '41387c24600f84e5000000']
};
var WC_OFF = 0x910, WC_FLAG = 0x60, WC_VT = 0x3bd81f8, PC_NUM_OFF = 0x190;
var tetherOff = false, tetherHooked = false, tetherN = 0;
function optGuard(k) { return hex(base.add(OPT[k][0]), OPT[k][1].length / 2) === OPT[k][1]; }
var TETHER_FREE_RADIUS = 1.0e7, tetherGuardN = 0;
function tetherGuards() {
  var r = [];
  if (optGuard('tetherPtOk')) {
    var a = base.add(OPT.tetherPtOk[0]), orig = new NativeFunction(a, 'uint8', ['pointer', 'pointer']);
    Interceptor.replace(a, new NativeCallback(function (self, pt) {
      if (self.add(0x118).readPointer().isNull()) {
        if (++tetherGuardN === 1) send({ t: 'TETHER_GUARD', time: ts(), info: 'déblocage sans laisse : point accepté (plantage évité)' });
        return 1;
      }
      return orig(self, pt);
    }, 'uint8', ['pointer', 'pointer']));
    r.push('tetherPtOk');
  }
  if (optGuard('tetherRad')) {
    var b = base.add(OPT.tetherRad[0]), origR = new NativeFunction(b, 'float', ['pointer']);
    Interceptor.replace(b, new NativeCallback(function (self) {
      if (self.add(0x118).readPointer().isNull()) {
        if (++tetherGuardN === 1) send({ t: 'TETHER_GUARD', time: ts(), info: 'rayon de laisse lu sans laisse : rayon libre (plantage évité)' });
        return TETHER_FREE_RADIUS;
      }
      return origR(self);
    }, 'float', ['pointer']));
    r.push('tetherRad');
  }
  send({ t: 'TETHER_GUARDS', time: ts(), info: r.length === 2 ? 'garde-fous de la laisse posés' : 'garde-fous incomplets : ' + JSON.stringify(r) });
}
function curWorld() {
  if (!findWorldRef) return null;
  try { return findWorldRef(); } catch (e) { return null; }
}
function worldComp(world) {
  try {
    var wc = world.add(WC_OFF).readPointer();
    if (wc.isNull() || !readable(wc)) return null;
    return wc.readPointer().equals(base.add(WC_VT)) ? wc : null;   // garde : vtable de UWorldComposition
  } catch (e) { return null; }
}

// Monde libre : le drapeau de streaming vit dans le monde chargé (remis à 0 à chaque changement de carte) -> réappliqué.
var freeWorld = false, fwLastWc = '';
setInterval(function () {
  if (!freeWorld) return;
  var w = curWorld(); if (!w) return;
  var map = readFString(w.add(0x6d0 + 0x28));
  if (!map || map.indexOf('/Game/maps/') < 0 || /front_?end/i.test(map)) return;
  var wc = worldComp(w); if (!wc) return;
  try {
    if (wc.add(WC_FLAG).readU8() !== 0) return;
    wc.add(WC_FLAG).writeU8(1);
    if (fwLastWc !== wc.toString()) { fwLastWc = wc.toString(); send({ t: 'STREAM_ALL', time: ts(), info: 'monde chargé autour de chaque joueur (WorldComposition=' + wc + ')' }); }
  } catch (e) {}
}, 3000);

// --- MESURE (diagnostic, rien posé tant que la RPC repstat n'est pas appelée) ---
// UActorChannel::ReplicateActor (0x1cd3500) : appelée par l'hôte pour chaque acteur candidat à l'envoi vers un invité ;
// renvoie vrai si quelque chose a été écrit. Canal->Actor en +0x68. On compte par canal pendant N secondes puis on
// regroupe par classe native (RVA de la vtable de l'acteur) : fréquence réelle d'examen et d'envoi par acteur.
var REP = [0x1cd3500, '40555356574154415541564157488dac'];
var repOn = false, repHooked = false, repMap = {}, repListener = null;

// --- FRÉQUENCE DE MISE À JOUR DES PERSONNAGES (zombies fluides chez les invités) ---
// Le jeu règle AActor::NetUpdateFrequency (+0x180) à 5 par seconde pour la classe de vtable 0x32e73d0 (personnages et
// zombies) : chez un invité ils avancent par à-coups. On relève la valeur au passage de chaque acteur dans
// ReplicateActor. Crochet en C (CModule) car appelé des milliers de fois par seconde ; repli en JavaScript si le
// compilateur embarqué de Frida est indisponible.
var FREQ_CLASS = 0x32e73d0, FREQ_HZ = 60;   // 60 : retenu après mesures (42 examens par seconde sur un hôte rapide, 29 sur un hôte modeste)
var freqCfg = Memory.alloc(16), freqMode = null;   // { void *vt; float hz; uint32 n; }
function freqApply(vtRva, hz) {
  if (hex(base.add(REP[0]), REP[1].length / 2) !== REP[1] && !freqMode && !repHooked) return { err: 'garde ReplicateActor différente : rien posé' };
  if (!freqMode) {
    try {
      var cm = new CModule([
        '#include <gum/guminterceptor.h>',
        'typedef struct { void * vt; float hz; unsigned int n; } Cfg;',
        'extern Cfg cfg;',
        'void onEnter (GumInvocationContext * ic)',
        '{',
        '  void ** ch = (void **) gum_invocation_context_get_nth_argument (ic, 0);',
        '  void ** actor;',
        '  float * f;',
        '  if (cfg.vt == 0 || ch == 0) return;',
        '  actor = (void **) ch[13];',                        // Canal->Actor (+0x68)
        '  if (actor == 0 || actor[0] != cfg.vt) return;',
        '  f = (float *) ((char *) actor + 0x180);',
        '  if (f[0] < cfg.hz) { f[0] = cfg.hz; cfg.n++; }',     // NetUpdateFrequency
        '  if (f[1] < cfg.hz) f[1] = cfg.hz;',                   // MinNetUpdateFrequency (+0x184) : sinon la fréquence
        '}'                                                      // adaptative retombe vers 2/s dès que l'acteur est calme
      ].join('\n'), { cfg: freqCfg });
      Interceptor.attach(base.add(REP[0]), { onEnter: cm.onEnter });
      freqApply.cm = cm;                                     // garder le module en vie
      freqMode = 'natif';
    } catch (e) {
      Interceptor.attach(base.add(REP[0]), {
        onEnter: function (args) {
          var vt = freqCfg.readPointer();
          if (vt.isNull()) return;
          try {
            var a = args[0].add(0x68).readPointer();
            if (a.isNull() || !a.readPointer().equals(vt)) return;
            var hzv = freqCfg.add(8).readFloat();
            if (a.add(0x180).readFloat() < hzv) { a.add(0x180).writeFloat(hzv); freqCfg.add(12).writeU32(freqCfg.add(12).readU32() + 1); }
            if (a.add(0x184).readFloat() < hzv) a.add(0x184).writeFloat(hzv);
          } catch (x) {}
        }
      });
      freqMode = 'javascript (' + e + ')';
    }
  }
  freqCfg.add(8).writeFloat(hz);
  freqCfg.add(12).writeU32(0);
  freqCfg.writePointer(hz > 0 ? base.add(vtRva) : ptr(0));
  return { actif: hz > 0, classe: '0x' + vtRva.toString(16), hz: hz, mode: freqMode };
}
function repInstall() {
  if (repHooked) return true;
  // si le crochet de fréquence est déjà posé, le début de la fonction est notre propre saut : la garde a déjà été validée
  if (!freqMode && hex(base.add(REP[0]), REP[1].length / 2) !== REP[1]) return false;
  repListener = Interceptor.attach(base.add(REP[0]), {
    onEnter: function (args) {
      this.k = null;
      if (!repOn) return;
      var a = null, vt = null;
      try { a = args[0].add(0x68).readPointer(); if (!a.isNull()) vt = a.readPointer(); } catch (x) { return; }
      if (!vt) return;
      this.k = args[0].toString();
      if (!repMap[this.k]) {
        var f = -1, fm = -1;
        try { f = a.add(0x180).readFloat(); fm = a.add(0x184).readFloat(); } catch (x) {}
        repMap[this.k] = { vt: '0x' + vt.sub(base).toString(16), calls: 0, sent: 0, f: f, fm: fm };
      }
    },
    onLeave: function (ret) {
      if (!this.k) return;
      var e = repMap[this.k];
      e.calls++;
      if ((ret.toInt32() & 0xff) !== 0) e.sent++;
    }
  });
  repHooked = true;
  return true;
}

// RPC lanceur : état de l'injection, Debug modifiable à chaud
rpc.exports = {
  ready: function () { return ok; },
  setdebug: function (b) { DEBUG = !!b; return DEBUG; },
  worldinfo: function () {
    var w = curWorld(); if (!w) return { err: 'World introuvable' };
    var wc = worldComp(w), r = { world: '' + w, map: readFString(w.add(0x6d0 + 0x28)), netdriver: '' + w.add(0x38).readPointer(),
                                 controllers: w.add(PC_NUM_OFF).readS32(), wc: wc ? '' + wc : null,
                                 tetherOff: tetherOff, tetherBloques: tetherN, mondeLibre: freeWorld,
                                 freqMode: freqMode, freqHz: freqCfg.add(8).readFloat(), freqEcritures: freqCfg.add(12).readU32() };
    if (wc) r.streamAll = wc.add(WC_FLAG).readU8();
    return r;
  },
  repstat: function (sec) {
    if (!ok) return { err: 'script inactif' };
    if (!repInstall()) return { err: 'garde ReplicateActor différente : rien posé' };
    sec = Math.max(1, Math.min(60, sec || 10));
    repMap = {}; repOn = true;
    return new Promise(function (resolve) {
      setTimeout(function () {
        repOn = false;
        // retirer le crochet de mesure : laissé en place, il ferait passer chaque envoi d'acteur par JavaScript
        // (des milliers d'appels par seconde) pour rien. Le crochet natif de fréquence, lui, reste.
        try { if (repListener) repListener.detach(); } catch (e) {}
        repListener = null; repHooked = false;
        var g = {};
        Object.keys(repMap).forEach(function (k) {
          var e = repMap[k], x = g[e.vt] || (g[e.vt] = { classe: e.vt, canaux: 0, calls: 0, sent: 0, sentMin: 1e9, sentMax: 0, fMin: 1e9, fMax: -1, fmMin: 1e9, fmMax: -1 });
          x.canaux++; x.calls += e.calls; x.sent += e.sent;
          x.fMin = Math.min(x.fMin, e.f); x.fMax = Math.max(x.fMax, e.f); x.fmMin = Math.min(x.fmMin, e.fm); x.fmMax = Math.max(x.fmMax, e.fm);
          x.sentMin = Math.min(x.sentMin, e.sent / sec); x.sentMax = Math.max(x.sentMax, e.sent / sec);
        });
        var out = Object.keys(g).map(function (k) {
          var x = g[k];
          return { classe: x.classe, canaux: x.canaux, examensParS: +(x.calls / x.canaux / sec).toFixed(1),
                   envoisParS: +(x.sent / x.canaux / sec).toFixed(1), envoisMin: +x.sentMin.toFixed(1), envoisMax: +x.sentMax.toFixed(1),
                   freq: +x.fMin.toFixed(1) + '..' + +x.fMax.toFixed(1), freqMin: +x.fmMin.toFixed(1) + '..' + +x.fmMax.toFixed(1) };
        }).sort(function (a, b) { return b.canaux - a.canaux; });
        resolve({ secondes: sec, canaux: Object.keys(repMap).length, classes: out.slice(0, 25) });
      }, sec * 1000);
    });
  },
  // setfreq <rva vtable> <hz> : relève NetUpdateFrequency des acteurs de cette classe (hz = 0 : arrête d'écrire, ne restaure pas)
  setfreq: function (vtRva, hz) {
    if (!ok) return { err: 'script inactif' };
    hz = Math.max(0, Math.min(100, hz || 0));
    var r = freqApply(vtRva, hz);
    send({ t: 'FREQ', time: ts(), info: JSON.stringify(r) });
    return r;
  },
  // Monde libre (lanceur v5, hôte) : laisse coupée + monde chargé autour de chaque joueur + personnages à FREQ_HZ mises à jour/s.
  // À appeler juste après l'injection, avant l'arrivée des invités.
  freeworld: function (on) {
    if (!ok) return { err: 'script inactif' };
    var r = { laisse: rpc.exports.settether(!!on), frequence: freqApply(FREQ_CLASS, on ? FREQ_HZ : 0) };
    r.streaming = optGuard('streamTest') ? 'automatique' : 'garde différente : désactivé';
    freeWorld = !!on && optGuard('streamTest');
    if (!on) { var w = curWorld(), wc = w ? worldComp(w) : null; if (wc) wc.add(WC_FLAG).writeU8(0); }
    send({ t: 'FREEWORLD', time: ts(), info: JSON.stringify(r) });
    return r;
  },
  settether: function (off) {
    if (!ok) return { err: 'script inactif' };
    if (off && !tetherHooked) {
      if (!optGuard('tetherStore')) return { err: 'garde tetherStore différente : rien posé' };
      Interceptor.attach(base.add(OPT.tetherStore[0]), function () {
        if (!tetherOff || this.context.rdi.isNull()) return;
        this.context.rdi = ptr(0);
        if (++tetherN === 1) send({ t: 'TETHER_OFF', time: ts(), info: 'UTetherComponent::BeginPlay : manager ignoré (invité sans laisse)' });
      });
      tetherHooked = true;
      tetherGuards();
    }
    tetherOff = !!off;
    return { tetherOff: tetherOff, bloques: tetherN };
  },
  setstream: function (all) {
    if (!ok) return { err: 'script inactif' };
    if (!optGuard('streamTest')) return { err: 'garde streamTest différente : rien écrit' };
    var w = curWorld(); if (!w) return { err: 'World introuvable' };
    var wc = worldComp(w); if (!wc) return { err: 'WorldComposition introuvable (World+0x910, vtable inattendue)' };
    var before = wc.add(WC_FLAG).readU8();
    wc.add(WC_FLAG).writeU8(all ? 1 : 0);
    send({ t: 'STREAM_ALL', time: ts(), info: 'WorldComposition=' + wc + ' +0x60 : ' + before + ' -> ' + (all ? 1 : 0) });
    return { before: before, after: wc.add(WC_FLAG).readU8() };
  }
};
