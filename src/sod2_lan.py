"""SOD2 LAN — lanceur co-op State of Decay 2 sans backend Xbox (héberger / rejoindre par IP).

Principe : injection Frida LOCALE (pas de frida-server) dans
StateOfDecay2-Win64-Shipping.exe :
  - Héberger : host_listen.js → transport sockets Windows + IpConnection, PreLogin accepté,
    UWorld::Listen sur 7777 dès qu'une partie solo est chargée.
  - Rejoindre : client_open.js (OPEN_FROM_MENU) → transport idem, stubs de session, puis
    « open <ip> » au clic sur Rejoindre (joueur au menu principal).
Le jeu doit rester injecté toute la partie (un détachement en cours de jeu a fait planter l'hôte).
Une seule injection par lancement du jeu : pour réessayer de rejoindre, on rappelle le script (RPC).
"""
import faulthandler
import json
import os
import queue
import socket
import subprocess
import sys
import threading
import time
import tkinter as tk
from tkinter import messagebox, scrolledtext

import frida

VERSION = "v5f"
APP = "SOD2 LAN " + VERSION
PROC = "StateOfDecay2-Win64-Shipping.exe"
PORT = 7777
CFG_DIR = os.path.join(os.environ.get("LOCALAPPDATA", "."), "SOD2LAN")
CFG = os.path.join(CFG_DIR, "config.json")
LOG = os.path.join(CFG_DIR, "sod2lan.log")
CRASH = os.path.join(CFG_DIR, "sod2lan-crash.log")
ENGINE_LOG = os.path.join(CFG_DIR, "moteur.log")   # logs du moteur (mode Debug + jeu lancé avec -log)
ENGINE_MAX = 20 * 1024 * 1024                        # au-delà : moteur.log -> moteur.log.old
CMD_FILE = os.path.join(CFG_DIR, "rpc.cmd")   # commandes de diagnostic lues toutes les secondes (cf poll_cmd)
UI_MAX_LINES = 2000          # l'affichage est borné ; le fichier journal reste complet
_log_lock = threading.Lock()


def write_log(line):
    try:
        os.makedirs(CFG_DIR, exist_ok=True)
        with _log_lock, open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def install_crash_traces():
    """Exe --windowed = pas de console : sans ça, une exception ou un crash natif ne laisse aucune trace."""
    import traceback

    def dump(kind, et, ev, tb):
        write_log(time.strftime("%H:%M:%S ") + "💥 EXCEPTION %s :\n%s" % (kind, "".join(traceback.format_exception(et, ev, tb))))

    sys.excepthook = lambda et, ev, tb: dump("principale", et, ev, tb)
    threading.excepthook = lambda a: dump("thread " + str(a.thread.name if a.thread else "?"),
                                          a.exc_type, a.exc_value, a.exc_traceback)
    try:
        os.makedirs(CFG_DIR, exist_ok=True)
        f = open(CRASH, "a", encoding="utf-8")
        f.write("=== démarrage lanceur %s ===\n" % time.strftime("%Y-%m-%d %H:%M:%S"))
        f.flush()
        faulthandler.enable(file=f, all_threads=True)   # pile Python de tous les threads en cas de crash natif
        install_crash_traces.f = f                        # garder le fichier ouvert
    except Exception:
        pass
    return dump

def res(name):
    """Script JS : embarqué dans l'exe (PyInstaller), sinon pris à côté de ce fichier."""
    if hasattr(sys, "_MEIPASS"):
        return os.path.join(sys._MEIPASS, name)
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), name)


def load_cfg():
    try:
        with open(CFG, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_cfg(c):
    os.makedirs(CFG_DIR, exist_ok=True)
    with open(CFG, "w", encoding="utf-8") as f:
        json.dump(c, f, indent=2)


def set_debug(src, debug):
    k = "var DEBUG = true;"
    if k not in src:
        raise RuntimeError("script inattendu (motif DEBUG absent)")
    return src.replace(k, "var DEBUG = %s;" % ("true" if debug else "false"), 1)


def engine_log_js():
    """Recopie des logs du moteur (console de « -log ») : ajoutée à la fin des deux scripts, active en mode Debug."""
    with open(res("engine_log.js"), encoding="utf-8") as f:
        s = "\n" + f.read()
    # blocage de la télémétrie de l'éditeur : toujours actif, hôte comme invité
    with open(res("block_telemetry.js"), encoding="utf-8") as f:
        return s + "\n" + f.read()


def write_engine(lines, dropped=0):
    """Logs du moteur dans un fichier à part (le journal du lanceur reste lisible) ; fichier borné à ENGINE_MAX."""
    try:
        os.makedirs(CFG_DIR, exist_ok=True)
        with _log_lock:
            if os.path.exists(ENGINE_LOG) and os.path.getsize(ENGINE_LOG) > ENGINE_MAX:
                os.replace(ENGINE_LOG, ENGINE_LOG + ".old")
            with open(ENGINE_LOG, "a", encoding="utf-8") as f:
                stamp = time.strftime("%H:%M:%S ")
                for l in "".join(lines).replace("\r", "").split("\n"):
                    if l.strip():
                        f.write(stamp + l + "\n")
                if dropped:
                    f.write(stamp + "[lanceur] %d écritures du moteur ignorées (débit trop élevé)\n" % dropped)
    except Exception:
        pass


def host_js(debug=False):
    with open(res("host_listen.js"), encoding="utf-8") as f:
        return set_debug(f.read(), debug) + engine_log_js()


def local_ips():
    try:
        ips = socket.gethostbyname_ex(socket.gethostname())[2]
    except Exception:
        ips = []
    return [i for i in ips if not i.startswith(("127.", "169.254."))]


def client_js(ip, debug=False):
    with open(res("client_open.js"), encoding="utf-8") as f:
        s = set_debug(f.read(), debug)
    s = s.replace("var HOST_IP = '127.0.0.1';", "var HOST_IP = %s;" % json.dumps(ip), 1)
    s = s.replace("var OPEN_FROM_MENU = false;", "var OPEN_FROM_MENU = true;", 1)
    s = s.replace("    if (stable < 5) return;", "    if (stable < 1) return;", 1)
    # pas de connexion automatique : elle est armée par le bouton Rejoindre (RPC)
    s = s.replace("  var done = false, stable = 0, last = '';", "  var done = true, stable = 0, last = '';", 1)
    s = s.replace("  setInterval(tick, 3000);", "  setInterval(tick, 1000);", 1)
    s = s.replace("  ready: function () { return ok; },",
                  "  ready: function () { return ok; },\n"
                  "  rejoin: function (ip) { HOST_IP = ip; cmd = Memory.allocUtf16String(ip);"
                  " stable = 0; done = false; return 'armé'; },", 1)
    for k in ("var HOST_IP = %s;" % json.dumps(ip), "var OPEN_FROM_MENU = true;", "if (stable < 1) return;",
              "var done = true, stable = 0", "setInterval(tick, 1000);", "rejoin: function"):
        if k not in s:
            raise RuntimeError("client_open.js inattendu (motif absent : %s)" % k)
    return s + engine_log_js()


class Launcher:
    def __init__(self, root):
        self.root = root
        self.cfg = load_cfg()
        self.session = None
        self.script = None
        self.mode_inj = None
        # file d'actions UI : les threads Frida/injection n'appellent JAMAIS Tk, seul pump() (thread Tk) le fait
        self.q = queue.Queue()
        root.title(APP)
        root.resizable(False, False)
        pad = {"padx": 8, "pady": 4}

        self.mode = tk.StringVar(value=self.cfg.get("mode", "join"))
        fm = tk.Frame(root)
        fm.pack(fill="x", **pad)
        self.rb_host = tk.Radiobutton(fm, text="Héberger la partie", variable=self.mode, value="host", command=self.refresh)
        self.rb_host.pack(side="left")
        self.rb_join = tk.Radiobutton(fm, text="Rejoindre un hôte", variable=self.mode, value="join", command=self.refresh)
        self.rb_join.pack(side="left", padx=12)

        fi = tk.Frame(root)
        fi.pack(fill="x", **pad)
        tk.Label(fi, text="IP de l'hôte :").pack(side="left")
        self.ip = tk.Entry(fi, width=24)
        self.ip.insert(0, self.cfg.get("ip", ""))
        self.ip.pack(side="left", padx=4)
        tk.Label(fi, text="(port UDP %d)" % PORT, fg="gray").pack(side="left")

        fb = tk.Frame(root)
        fb.pack(fill="x", **pad)
        self.act = tk.Button(fb, text="", width=30, command=self.action)
        self.act.pack(side="left")

        # Monde libre (hôte seulement) : laisse coupée, monde vivant autour de chaque joueur, zombies fluides chez les invités
        self.free = tk.BooleanVar(value=self.cfg.get("freeworld", True))
        self.cb_free = tk.Checkbutton(root, text="Monde libre : pas de laisse, monde vivant partout, zombies plus fluides "
                                                 "(hôte)", variable=self.free)
        self.cb_free.pack(anchor="w", **pad)

        self.debug = tk.BooleanVar(value=False)   # décochée à chaque démarrage
        self.dbg = False
        tk.Checkbutton(root, text="Debug (journal détaillé, activable à tout moment)",
                       variable=self.debug, command=self.toggle_debug).pack(anchor="w", **pad)
        self.state_lbl = tk.Label(root, text="", fg="#a60", justify="left")
        self.state_lbl.pack(anchor="w", **pad)
        self.help = tk.Label(root, text="", justify="left", fg="#333", wraplength=560)
        self.help.pack(fill="x", **pad)
        self.out = scrolledtext.ScrolledText(root, width=78, height=14, state="disabled", font=("Consolas", 9))
        self.out.pack(**pad)
        self.refresh()
        root.protocol("WM_DELETE_WINDOW", self.quit)
        self.pump()
        self.poll_cmd()

    # --- pilotage par fichier (diagnostic à distance) : une commande par ligne dans CMD_FILE, résultat dans le journal
    #     host | join <ip> | free 0|1 | debug 0|1 | rpc <nom> [args…]   (ex. rpc worldinfo, rpc repstat 10)
    def poll_cmd(self):
        try:
            if os.path.exists(CMD_FILE) and os.path.getsize(CMD_FILE) > 0:
                with open(CMD_FILE, encoding="utf-8-sig") as f:
                    lines = [l.strip() for l in f if l.strip()]
                open(CMD_FILE, "w").close()
                for line in lines:
                    self.run_cmd(line)
        except Exception as e:
            write_log(time.strftime("%H:%M:%S ") + "Erreur commande : %r" % e)
        self.root.after(1000, self.poll_cmd)

    def run_cmd(self, line):
        p = line.split()
        self.log("CMD %s" % line)
        if p[0] in ("host", "join") and self.script is None:
            self.mode.set(p[0])
            if p[0] == "join" and len(p) > 1:
                self.ip.config(state="normal")
                self.ip.delete(0, "end")
                self.ip.insert(0, p[1])
            self.refresh()
            self.action()
        elif p[0] == "join" and self.script is not None and len(p) > 1 and self.mode_inj == "join":
            self.ip.delete(0, "end")
            self.ip.insert(0, p[1])
            self.action()
        elif p[0] == "free" and len(p) > 1 and self.script is None:
            self.free.set(p[1] == "1")
        elif p[0] == "debug" and len(p) > 1:
            self.debug.set(p[1] == "1")
            self.toggle_debug()
        elif p[0] == "rpc" and len(p) > 1 and self.script is not None:
            def conv(a):
                if a.lower() in ("true", "false"):
                    return a.lower() == "true"
                try:
                    return int(a, 0)
                except ValueError:
                    return a

            def call(scr=self.script, name=p[1], args=[conv(a) for a in p[2:]]):
                try:
                    self.log("CMD rpc %s -> %s" % (name, json.dumps(getattr(scr.exports_sync, name)(*args), ensure_ascii=False)))
                except Exception as e:
                    self.log("CMD rpc %s : échec %s" % (name, e))
            threading.Thread(target=call, daemon=True).start()   # un appel long (repstat) ne doit pas figer la fenêtre
        else:
            self.log("CMD ignorée (inconnue, ou état du lanceur incompatible)")

    # --- UI
    def pump(self):
        """Thread Tk uniquement : applique les actions déposées par les autres threads."""
        try:
            for _ in range(500):
                fn = self.q.get_nowait()
                try:
                    fn()
                except Exception as e:
                    write_log(time.strftime("%H:%M:%S ") + "Erreur affichage : %r" % e)
        except queue.Empty:
            pass
        self.root.after(100, self.pump)

    def lock(self, injected):
        """Une seule injection par lancement du jeu : on fige le mode tant que le jeu est préparé."""
        def ui():
            st = "disabled" if injected else "normal"
            self.rb_host.config(state=st)
            self.rb_join.config(state=st)
            self.cb_free.config(state="disabled" if injected or self.mode.get() != "host" else "normal")
            if injected and self.mode_inj == "host":
                self.act.config(state="disabled")
                self.state_lbl.config(text="Jeu préparé (hébergement actif). Pour changer de mode : relancer le jeu.")
            elif injected:
                self.act.config(state="normal")
                self.state_lbl.config(text="Jeu préparé (rejoindre). « Rejoindre » relance une tentative ; "
                                           "pour changer de mode : relancer le jeu.")
            else:
                self.act.config(state="normal")
                self.state_lbl.config(text="")
        self.q.put(ui)

    def toggle_debug(self):
        d = self.debug.get()
        self.dbg = d
        if self.script is not None:
            try:
                self.script.exports_sync.setdebug(d)
            except Exception as e:
                self.log("Debug non appliqué : %s" % e)
                return
        self.log("Debug %s%s" % ("activé : journal détaillé dans " + LOG if d else "désactivé",
                                 "" if self.script is not None else " (appliqué à l'injection)"))

    def refresh(self):
        self.cb_free.config(state="normal" if self.mode.get() == "host" and self.script is None else "disabled")
        if self.mode.get() == "host":
            self.act.config(text="Héberger (au menu principal)")
            self.ip.config(state="disabled")
            ips = ", ".join(local_ips()) or "?"
            self.help.config(text="Lance le jeu, attends le MENU PRINCIPAL, clique « Héberger », puis charge ta partie "
                                  "(Campagne → Continuer). L'écoute s'ouvre toute seule.\n"
                                  "Ton IP en réseau local : %s. Sur internet : donne ton IP PUBLIQUE (cherche « mon ip ») "
                                  "et redirige le port UDP %d de ta box vers ce PC.\n"
                                  "Pour quitter : attends une sauvegarde (≤ 5 min) et quitte AVANT les invités." % (ips, PORT))
        else:
            self.act.config(text="Rejoindre (au menu principal)")
            self.ip.config(state="normal")
            self.help.config(text="Lance le jeu, attends le MENU PRINCIPAL (pas « Appuyez sur une touche »), puis clique "
                                  "« Rejoindre ». Valide « Rejoindre la partie » puis la difficulté. Si l'hôte affiche une "
                                  "fenêtre, il doit la valider pour que ton chargement se termine. Le message « code 5 » "
                                  "quand l'hôte quitte est normal (clique OK).")

    def log(self, msg):
        line = time.strftime("%H:%M:%S ") + msg
        write_log(line)

        def ui():
            self.out.config(state="normal")
            self.out.insert("end", line + "\n")
            n = int(self.out.index("end-1c").split(".")[0])
            if n > UI_MAX_LINES:
                self.out.delete("1.0", "%d.0" % (n - UI_MAX_LINES + 1))
            self.out.see("end")
            self.out.config(state="disabled")
        self.q.put(ui)

    def persist(self):
        self.cfg.update({"mode": self.mode.get(), "ip": self.ip.get().strip(), "freeworld": bool(self.free.get())})
        save_cfg(self.cfg)

    # --- actions
    def find_pid(self):
        # tasklist (Windows) : l'énumération Frida locale ne voit pas toujours le jeu quand le lanceur a de simples droits utilisateur
        try:
            out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq " + PROC, "/FO", "CSV", "/NH"],
                                 capture_output=True, text=True, creationflags=0x08000000).stdout
            for line in out.splitlines():
                parts = [x.strip('"') for x in line.split('","')]
                if len(parts) > 1 and parts[0].lower() == PROC.lower():
                    return int(parts[1])
        except Exception as e:
            self.log("Erreur tasklist : %s" % e)
        try:
            for p in frida.get_local_device().enumerate_processes():
                if p.name.lower() == PROC.lower():
                    return p.pid
        except Exception as e:
            self.log("Erreur liste process : %s" % e)
        return None

    def action(self):
        self.persist()
        mode = self.mode.get()
        ip = self.ip.get().strip()
        if mode == "join" and not ip:
            messagebox.showerror(APP, "Entre l'IP de l'hôte.")
            return
        if self.script is not None:
            if self.mode_inj != mode:
                messagebox.showwarning(APP, "Le jeu est déjà préparé en mode « %s ». Relance le jeu pour changer de mode."
                                       % ("héberger" if self.mode_inj == "host" else "rejoindre"))
                return
            if mode == "join":
                try:
                    self.script.exports_sync.rejoin(ip)
                    self.log("Connexion à %s armée (le jeu doit être au menu principal)." % ip)
                except Exception as e:
                    self.log("Échec : %s" % e)
            else:
                self.log("Hébergement déjà actif.")
            return
        threading.Thread(target=self.inject, args=(mode, ip, self.debug.get(), bool(self.free.get())), daemon=True).start()

    def inject(self, mode, ip, dbg, free=False):
        pid = self.find_pid()
        if not pid:
            self.log("Jeu non trouvé : lance-le d'abord et attends le menu principal.")
            return
        try:
            src = host_js(dbg) if mode == "host" else client_js(ip, dbg)
            self.log("Injection dans le jeu (PID %d)…" % pid)
            sess = frida.get_local_device().attach(pid)
            scr = sess.create_script(src)
            scr.on("message", self.on_msg)
            sess.on("detached", lambda reason, crash: self.on_detach(reason, crash))
            scr.load()
            if not scr.exports_sync.ready():
                # gardes en échec : rien n'a été posé, on se détache proprement (message déjà affiché par on_msg)
                try:
                    sess.detach()
                except Exception:
                    pass
                return
            self.session, self.script, self.mode_inj = sess, scr, mode
            self.lock(True)
            if mode == "host":
                if free:
                    # avant l'arrivée des invités : la coupure de laisse n'agit que sur ceux qui rejoignent ensuite
                    try:
                        r = scr.exports_sync.freeworld(True)
                        bad = [k for k in ("laisse", "frequence") if isinstance(r.get(k), dict) and r[k].get("err")]
                        if "désactivé" in str(r.get("streaming", "")):
                            bad.append("streaming")
                        if bad:
                            self.log("⚠️ Monde libre partiel (non appliqué : %s). Détail : %s" % (", ".join(bad), r))
                        else:
                            self.log("Monde libre actif : pas de laisse, monde vivant autour de chaque joueur, "
                                     "zombies plus fluides chez les invités.")
                    except Exception as e:
                        self.log("⚠️ Monde libre non appliqué : %s" % e)
                self.log("Prêt. Charge ta partie (Campagne → Continuer) : l'écoute s'ouvrira toute seule.")
            else:
                scr.exports_sync.rejoin(ip)
                self.log("Connexion à %s en cours…" % ip)
        except frida.ProcessNotRespondingError as e:
            self.log("❌ Le jeu refuse l'injection (%s). Relance le jeu normalement (pas en administrateur) "
                     "et réessaie au menu principal ; vérifie que l'antivirus ne bloque pas SOD2-LAN." % e)
        except frida.PermissionDeniedError as e:
            self.log("❌ Accès refusé au jeu (%s) : le jeu tourne-t-il en administrateur ? Relance-le normalement." % e)
        except Exception as e:
            self.log("❌ Échec de l'injection : %s" % e)

    def on_msg(self, m, data):
        if m.get("type") == "error":
            self.log("Erreur script : %s" % m.get("description"))
            return
        if m.get("type") != "send":
            return
        p = m.get("payload") or {}
        t, info = p.get("t", ""), p.get("info", "")
        if t == "ENGINE_LOG":
            # logs du moteur : dans moteur.log seulement, jamais dans la fenêtre (trop bavard)
            write_engine(p.get("lines") or [], p.get("dropped") or 0)
            if not getattr(self, "_engine_seen", False):
                self._engine_seen = True
                self.log("Logs du moteur captés : %s" % ENGINE_LOG)
            return
        dbg = self.dbg   # copie du booléen (on_msg tourne dans un thread Frida, pas dans celui de Tk)
        if dbg:
            self.log(("%s %s" % (t, info))[:2000])
        txt = None
        if t == "ABORT" and "deja_patche" in info:
            txt = ("⚠️ Ce jeu a déjà été préparé par une session précédente du lanceur. Pour héberger ou rejoindre à "
                   "nouveau (ou changer de mode) : quitte le jeu et relance-le.")
        elif t == "ABORT":
            txt = ("⚠️ Version du jeu non reconnue : ce lanceur n'est pas compatible avec cette version "
                   "(mise à jour du jeu ?). Rien n'a été modifié dans le jeu.")
        elif t == "LISTEN_DONE":
            ok = "ret=1" in info and "->0x0" not in info
            txt = ("✅ Écoute ouverte sur le port %d : les joueurs peuvent rejoindre." % PORT if ok else
                   "❌ Impossible d'ouvrir l'écoute sur le port %d (déjà utilisé par un autre programme ?)." % PORT)
        elif t in ("LISTEN_EXC", "OPEN_EXC", "OPEN_ABORT"):
            txt = "❌ Erreur : %s %s" % (t, info)
        elif t == "BROWSE_RET" and "Host" in info:
            txt = "Connexion en cours vers l'hôte… (valide « Rejoindre la partie » dans le jeu)"
        elif t == "NET_FAILURE":
            if "Host closed" in info:
                txt = "L'hôte a quitté la partie (le message « code 5 » dans le jeu est normal : clique OK)."
            elif "Server full" in info:
                txt = ("❌ Partie pleine : 4 joueurs maximum (l'hôte + 3). Le message « code 8 » dans le jeu vient de là ; "
                       "attends qu'une place se libère.")
            elif "Pending" in info:
                txt = ("❌ Impossible de joindre l'hôte : vérifie l'IP, que l'hôte a cliqué « Héberger » et chargé sa partie, "
                       "et sur internet la redirection du port UDP %d sur sa box." % PORT)
            elif "ConnectionLost" in info or "ConnectionTimeout" in info:
                txt = "⚠️ Connexion perdue avec l'autre joueur. %s" % info
            else:
                txt = "⚠️ Réseau : %s" % info
        elif t == "ASSERT":
            txt = "❌ Erreur interne du jeu : %s — coche Debug, refais la manip et envoie %s" % (info[:200], LOG)
        elif t == "TELEMETRY_BLOCKED":
            txt = "Télémétrie du jeu vers l'éditeur bloquée."
        elif t == "TELEMETRY_ERR":
            txt = "⚠️ Télémétrie non bloquée : %s" % info
        elif t == "PAUSE_BLOCKED":
            txt = "Pause désactivée pendant la co-op (Échap ouvre le menu sans figer les invités)."
        elif t == "READY":
            txt = "Script actif."
        if txt and not dbg:
            self.log(txt)
        elif txt and dbg and t not in ("READY",):
            self.log("» " + txt)

    def on_detach(self, reason, crash):
        self.session = self.script = self.mode_inj = None
        self.lock(False)
        self.log("Jeu fermé ou détaché (%s)." % reason)

    def quit(self):
        if self.session is not None and not messagebox.askyesno(
                APP, "Le jeu est encore en cours : fermer le lanceur couperait le réseau de la partie.\nFermer quand même ?"):
            return
        self.root.destroy()


if __name__ == "__main__":
    dump = install_crash_traces()
    r = tk.Tk()
    r.report_callback_exception = lambda et, ev, tb: dump("Tk", et, ev, tb)
    Launcher(r)
    r.mainloop()
