/*
 * client_open.js : côté invité. On ne détourne pas le chargement d'une partie solo (le jeu annule alors la connexion
 * en attente, erreur 2010). On déclenche la connexion à part, comme la commande console « open <ip> » :
 * UGameEngine::Exec (RVA 0x205b620) route OPEN vers vtable[+0x3b0] = HandleOpenCommand(this, Cmd, Ar, InWorld)
 * -> SetClientTravel -> TickWorldTravel (flux UE4 standard) -> Browse(Host=ip) -> UPendingNetGame.
 * S'y ajoutent : transport redirigé, journal des erreurs réseau et de Browse, sondes Winsock en mode Debug.
 * Exe de référence : Steam v38.2, SHA-256 EBF0A73E164BAA70…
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

var HOST_IP = '127.0.0.1';
var DEBUG = true;            // false (lanceur, case Debug décochée) : pas de sondes Winsock, messages réduits
var OPEN_FROM_MENU = false;   // true : déclenche « open » depuis le menu principal (FrontEnd), sans partie solo
function bt(ctx) {
  try { return Thread.backtrace(ctx, Backtracer.ACCURATE).slice(0, 12).map(function (p) {
    return inModule(p) ? 'exe+0x' + p.sub(base).toString(16) : (DebugSymbol.fromAddress(p).toString() || p.toString()); }).join(' < '); }
  catch (e) { return 'bt_exc ' + e; }
}
var SIG = {
  daytonGSS:  [0x024ccd0, '40534883ec20488b0533d22f'],
  baseGSS:    [0x2a945a0, '4883ec2833c0488d4c243848'],
  daytonICC:  [0x024efa0, '40534883ec20488bd9488d15'],
  baseICC:    [0x1e2ca70, '40534883ec304883b9c80000'],
  browse:     [0x2052f60, '48895c24084c894c2420555657'],
  netFailure: [0x040e490, '48896c242057415641574883ec604533'],
  exec:       [0x205b620, '48895c2408488974241048897c24204c'],
  sessDiff:   [0x4218b0,  '48895c24105556574883ec60488b0133'],   // UDaytonGameInstance::TryGetSessionGameDifficulty
  sessMode:   [0x421a50,  '405356574883ec60c6020033f6488b01'],   // UDaytonGameInstance::TryGetSessionGamePlayMode
  assertFail: [0x10ed2b0, '4c894c24205355564156b868290000e8']    // check()/ensure fatal (« Assertion failed: %s »)
};
var ok = true, already = false, A = {};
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
  var pWinSS = base.add(0x463b248), GENGINE = base.add(0x4724520), VT = base.add(0x3bd6cd8);
  var FURL_OFF = 0x6d0, NETDRIVER_OFF = 0x38, MAP_OFF = 0x28;

  // --- 1) transport : sockets Windows + IpConnection (comme l'hôte) ---
  var baseGSSfn = new NativeFunction(A.baseGSS, 'pointer', ['pointer']);
  var baseICCfn = new NativeFunction(A.baseICC, 'bool', ['pointer']);
  Interceptor.replace(A.daytonGSS, new NativeCallback(function (self) {
    var ss = pWinSS.readPointer(); return ss.isNull() ? baseGSSfn(self) : ss;
  }, 'pointer', ['pointer']));
  Interceptor.replace(A.daytonICC, new NativeCallback(function (self) { return baseICCfn(self); }, 'bool', ['pointer']));
  send({ t: 'PATCH_OK', info: 'transport redirigé (Windows sockets + IpConnection)' });

  // --- 2) échecs réseau UE4 (+ pile) ---
  var FAIL = ['NetDriverAlreadyExists','NetDriverCreateFailure','NetDriverListenFailure','ConnectionLost','ConnectionTimeout',
              'FailureReceived','OutdatedClient','OutdatedServer','PendingConnectionFailure','NetGuidMismatch','NetChecksumMismatch'];
  var NFRATE = {};
  Interceptor.attach(A.netFailure, {
    onEnter: function (args) {
      var type = args[3].toInt32() & 0xff, msg = '';
      try { var d = args[4].readPointer(), n = args[4].add(8).readS32(); if (!d.isNull() && n > 0) msg = d.readUtf16String(n - 1); } catch (e) {}
      // limité : 1 message par type toutes les 10 s (ConnectionLost est répété à chaque frame quand l'hôte part)
      var k = 'NF' + type, now = Date.now(), r = NFRATE[k] || (NFRATE[k] = { t: 0, n: 0 });
      r.n++;
      if (now - r.t < 10000) return;
      var extra = r.n > 1 ? ' (x' + r.n + ')' : '';
      r.t = now; r.n = 0;
      send({ t: 'NET_FAILURE', time: ts(), info: (FAIL[type] || type) + ' : "' + msg + '"' + extra + (DEBUG ? ' | pile: ' + bt(this.context) : '') });
    }
  });

  // --- 2bis) session en ligne absente offline : les lectures de réglages de session renvoient TOptional « non défini »
  //     (sinon check(Sessions.IsValid()) / check(NamedSession) -> fatal 0x00000001 ; l'appelant a un défaut prévu).
  var STUBN = {};
  ['sessDiff', 'sessMode'].forEach(function (k) {
    Interceptor.replace(A[k], new NativeCallback(function (self, out) {
      try { out.writeU8(0); } catch (e) {}
      STUBN[k] = (STUBN[k] || 0) + 1;
      if (STUBN[k] === 1) send({ t: 'SESSION_STUB', time: ts(), info: k + ' -> TOptional vide (1er appel ; les suivants ne sont plus journalisés)' });
      return out;
    }, 'pointer', ['pointer', 'pointer']));
  });
  // journal de toute assertion SOD2/UE4 avant le fatal
  Interceptor.attach(A.assertFail, {
    onEnter: function (args) {
      var e = '', f = '', m = '';
      try { e = args[0].readAnsiString(200); } catch (x) {}
      try { f = args[1].readAnsiString(200); } catch (x) {}
      try { m = args[3].readUtf16String(200); } catch (x) {}
      send({ t: 'ASSERT', time: ts(), info: 'expr="' + e + '" ' + f + ':' + args[2].toInt32() + ' msg="' + m + '" | pile: ' + bt(this.context) });
    }
  });
  send({ t: 'PATCH_OK', info: 'TryGetSessionGameDifficulty/GamePlayMode neutralisés, assertions journalisées' });

  // --- 3) Browse : log seul, AUCUNE réécriture (+ pile si Host non vide) ---
  Interceptor.attach(A.browse, {
    onEnter: function (args) {
      var url = args[2];
      this.h = readFString(url.add(0x10)) || '';
      send({ t: 'BROWSE', time: ts(), info: 'Host "' + this.h + '" port ' + url.add(0x20).readS32() + ' map "' + (readFString(url.add(0x28)) || '') + '"'
        + (this.h ? ' | pile: ' + bt(this.context) : '') });
    },
    onLeave: function (ret) { send({ t: 'BROWSE_RET', time: ts(), info: 'EBrowseReturnVal=' + ret.toInt32() + (this.h ? ' (Host ' + this.h + ')' : '') }); }
  });

  // --- 4) « open HOST_IP » une fois le solo stable ---
  function findWorld() {
    var geng; try { geng = GENGINE.readPointer(); } catch (e) { return null; }
    if (geng.isNull() || !readable(geng)) return null;
    for (var off = 0; off < 0x9000; off += 8) {
      var p1; try { p1 = geng.add(off).readPointer(); } catch (e) { continue; }
      if (p1.isNull() || !readable(p1)) continue;
      var vt1; try { vt1 = p1.readPointer(); } catch (e) { continue; }
      if (vt1.equals(VT)) return p1;
      if (!inModule(vt1)) continue;
      for (var o2 = 0; o2 < 0x1200; o2 += 8) {
        var p2; try { p2 = p1.add(o2).readPointer(); } catch (e) { break; }
        if (p2.isNull() || !readable(p2)) continue;
        var vt2; try { vt2 = p2.readPointer(); } catch (e) { continue; }
        if (vt2.equals(VT)) return p2;
      }
    }
    return null;
  }
  // FOutputDevice factice (Ar) : vtable de 32 no-op renvoyant 0
  var noop = new NativeCallback(function () { return ptr(0); }, 'pointer', ['pointer', 'pointer', 'pointer', 'pointer']);
  var fakeVt = Memory.alloc(32 * 8); for (var i = 0; i < 32; i++) fakeVt.add(i * 8).writePointer(noop);
  var fakeAr = Memory.alloc(0x40); fakeAr.writePointer(fakeVt);
  var cmd = Memory.allocUtf16String(HOST_IP);

  var done = false, stable = 0, last = '';
  function tick() {
    if (done) return;
    var world = findWorld();
    if (!world) return;
    var map = readFString(world.add(FURL_OFF + MAP_OFF));
    var nd = world.add(NETDRIVER_OFF).readPointer();
    var st = 'World=' + world + ' map="' + (map || '?') + '" NetDriver=' + nd;
    if (st !== last) { send({ t: 'STATE', time: ts(), info: st }); last = st; }
    var inMenu = !!map && /front_?end/i.test(map);
    var inSolo = !!map && map.indexOf('/Game/maps/') >= 0 && !inMenu;
    if (OPEN_FROM_MENU ? !inMenu : !inSolo) { stable = 0; return; }
    stable++;
    if (stable < 5) return;   // ~15 s stables (menu affiché ou fin d'écran de chargement solo)
    done = true;
    var eng = GENGINE.readPointer(), vt = eng.readPointer(), fn = vt.add(0x3b0).readPointer();
    if (!inModule(fn)) { send({ t: 'OPEN_ABORT', time: ts(), info: 'vtable[0x3b0] hors module : ' + fn }); return; }
    send({ t: 'CALL_OPEN', time: ts(), info: 'HandleOpenCommand(engine=' + eng + ', "' + HOST_IP + '", Ar factice, world=' + world + ') fn=exe+0x' + fn.sub(base).toString(16) });
    try {
      var r = new NativeFunction(fn, 'uint8', ['pointer', 'pointer', 'pointer', 'pointer'])(eng, cmd, fakeAr, world);
      send({ t: 'OPEN_RET', time: ts(), info: 'ret=' + r });
    } catch (e) { send({ t: 'OPEN_EXC', time: ts(), info: '' + e }); }
  }
  setInterval(tick, 3000);
  send({ t: 'READY', time: ts(), info: 'client_open.js actif, HOST_IP=' + HOST_IP + ', base=' + base });
}

// ===================== SONDES WINSOCK (client_probe, lecture seule) — seulement si DEBUG =====================
var probesOn = false;
function installProbes() {
  if (probesOn || !ok) return;
  probesOn = true;
  var ws = Process.getModuleByName('ws2_32.dll');
  function ex(n) { try { return ws.getExportByName(n); } catch (e) { return null; } }
  var HOSTN = HOST_IP.split('.').map(Number);
  function sa(p) {     // sockaddr_in -> "ip:port" ou null
    try { if (p.isNull() || p.readU16() !== 2) return null;
      var port = (p.add(2).readU8() << 8) | p.add(3).readU8();
      var ip = [0,1,2,3].map(function (i) { return p.add(4 + i).readU8(); });
      return ip.join('.') + ':' + port; } catch (e) { return null; }
  }
  function hx(p, n) { try { return hex(p, Math.min(n, 96)); } catch (e) { return '?'; } }
  var tracked = {};
  var PKTN = 0, PKTMAX = 200;   // seuls les 200 premiers paquets sont journalisés (le résumé POLL/s continue)   // socket -> stats
  var target = HOST_IP + ':7777';
  function st(s) { var k = s.toString(); return tracked[k]; }

  var pSendto = ex('sendto');
  if (pSendto) Interceptor.attach(pSendto, {
    onEnter: function (a) {
      var to = sa(a[4]);
      if (to === target) {
        var k = a[0].toString();
        if (!tracked[k]) { tracked[k] = { polls: 0, data: 0, wb: 0 }; send({ t: 'SOCK_TRACK', time: ts(), info: 'socket ' + k + ' -> ' + target }); }
        if (DEBUG && ++PKTN <= PKTMAX) send({ t: 'SENDTO', time: ts(), info: 's=' + k + ' len=' + a[2].toInt32() + ' ' + hx(a[1], a[2].toInt32()) });
      }
    }
  });
  ['recvfrom', 'WSARecvFrom'].forEach(function (name) {
    var p = ex(name); if (!p) return;
    Interceptor.attach(p, {
      onEnter: function (a) {
        this.s = a[0]; this.k = a[0].toString(); this.name = name;
        if (name === 'recvfrom') { this.buf = a[1]; this.from = a[4]; }
        else { this.wsabuf = a[1]; this.pRecvd = a[3]; this.from = a[5]; }
      },
      onLeave: function (r) {
        var t = tracked[this.k], ret = r.toInt32();
        var n = -1, buf = null;
        if (this.name === 'recvfrom') { n = ret; buf = this.buf; }
        else if (ret === 0) { try { n = this.pRecvd.readU32(); buf = this.wsabuf.add(8).readPointer(); } catch (e) {} }
        var from = n > 0 ? sa(this.from) : null;
        if (t) { t.polls++; if (n < 0) t.wb++; }
        if (n > 0 && (t || (from && from.indexOf(HOST_IP + ':') === 0))) {
          if (t) t.data++;
          if (DEBUG && ++PKTN <= PKTMAX) send({ t: 'RECV', time: ts(), info: name + ' s=' + this.k + ' from=' + from + ' len=' + n + ' ' + hx(buf, n) });
        }
      }
    });
  });
  var pClose = ex('closesocket');
  if (pClose) Interceptor.attach(pClose, {
    onEnter: function (a) { var k = a[0].toString(); if (tracked[k]) { if (DEBUG) send({ t: 'CLOSESOCKET', time: ts(), info: 's=' + k + ' stats=' + JSON.stringify(tracked[k]) + ' | pile: ' + bt(this.context) }); delete tracked[k]; } }
  });
  setInterval(function () {
    if (!DEBUG) return;
    Object.keys(tracked).forEach(function (k) {
      var t = tracked[k];
      send({ t: 'POLL', time: ts(), info: 's=' + k + ' recv-appels/1s=' + t.polls + ' (vides ' + t.wb + ', données ' + t.data + ')' });
      t.polls = 0; t.wb = 0; t.data = 0;
    });
  }, 1000);
  send({ t: 'PROBE_READY', time: ts(), info: 'sondes Winsock posées (sendto/recvfrom/WSARecvFrom/closesocket)' });
}
if (DEBUG) installProbes();

// RPC lanceur : état de l'injection, Debug modifiable à chaud (sondes posées au premier passage en Debug)
rpc.exports = {
  ready: function () { return ok; },
  setdebug: function (b) { DEBUG = !!b; if (DEBUG) installProbes(); return DEBUG; }
};
