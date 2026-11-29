# SOD2 LAN direct

*[English version](README.md)*

Un petit lanceur pour jouer à **State of Decay 2** en co-op **en connexion directe** entre joueurs (réseau local ou internet), sans passer par le relais en ligne du jeu.

## Pourquoi

Le co-op d'origine fait passer tout le trafic par un serveur relais, même entre deux PC branchés sur la même box. Quand on habite loin de ces serveurs (nous sommes à La Réunion), ça donne environ 400 ms de latence : injouable. Ici, les invités se connectent directement au PC de l'hôte.

## Ce que ce n'est pas

- **Ce n'est pas un crack et le jeu n'est pas fourni.** Chaque joueur doit posséder le jeu. Ce dépôt ne contient aucun fichier du jeu.
- Ce projet n'est pas affilié à Undead Labs, Xbox Game Studios ni Microsoft.
- Rien n'est écrit dans le dossier du jeu : tout se fait en mémoire, pendant que le jeu tourne, et disparaît à sa fermeture.

## Version du jeu prise en charge

- **State of Decay 2 version 38.2 (build 741435), édition Steam, Windows 64 bits.**
- Fichier `StateOfDecay2-Win64-Shipping.exe` de 76 998 672 octets, SHA-256 commençant par `EBF0A73E164BAA70`.
- Avant de toucher quoi que ce soit, le lanceur vérifie quelques octets du jeu à chaque endroit qu'il modifie. Si la version ne correspond pas, il s'arrête et affiche « Version du jeu non reconnue », sans rien modifier.
- La version Microsoft Store / Game Pass n'a pas été essayée.

## État des essais

| Quoi | État |
|---|---|
| Co-op à 4 joueurs en réseau local | validé (déplacement, combat, fouille, sauvegardes, 56 minutes sans plantage) |
| Édition Steam achetée | essai réussi en réseau local |
| Par internet (redirection de port) | essayé avec succès à 2 joueurs, édition Steam des deux côtés, deux connexions du même opérateur (3 à 5 ms de latence). Pas encore essayé entre régions éloignées ni à plus de 2 joueurs |
| Plus de 4 joueurs | impossible : à 5, l'hôte plante |

## Téléchargement

Le programme tout prêt, `SOD2-LAN.exe`, est sur la page [Releases](https://github.com/sebh974/sod2-lan-direct/releases). Il n'y a rien à installer : un seul fichier, à lancer.

Il est aussi sur [Nexus Mods](https://www.nexusmods.com/stateofdecay2/mods/1810), même fichier.

## Mode d'emploi

1. Chaque joueur lance le jeu normalement et va jusqu'au **menu principal** (pas l'écran « Appuyez sur une touche »). Sur Steam, le jeu exige la connexion au compte Xbox pour atteindre ce menu.
2. Chaque joueur ouvre `SOD2-LAN.exe`.
3. **L'hôte** choisit « Héberger la partie », clique « Héberger », puis charge sa partie (Campagne, Continuer). L'écoute s'ouvre toute seule sur le port UDP 7777.
4. **Un invité** choisit « Rejoindre un hôte », saisit l'adresse IP de l'hôte et clique « Rejoindre ». Dans le jeu : « Rejoindre la partie », puis valider la difficulté.
5. Si une fenêtre s'affiche chez l'hôte, il doit la valider, sinon l'invité reste en chargement.
6. **Laisser le lanceur ouvert toute la partie.** Le fermer coupe le réseau.
7. Pour quitter : attendre une sauvegarde automatique (5 minutes au plus), et **l'hôte quitte en premier**. L'invité voit « Erreur réseau, code 5 » : c'est normal, cliquer OK.

Pour changer de rôle (hôte ou invité), ou pour réhéberger, il faut relancer le jeu.

### Par internet

L'hôte donne son adresse IP publique et redirige le **port UDP 7777** de sa box vers son PC.

### L'option « Monde libre » (hôte)

Cochée par défaut. Elle change trois choses par rapport au co-op d'origine :

- les invités ne sont plus ramenés de force près de l'hôte (plus de « laisse ») ;
- le monde est chargé autour de chaque joueur, pas seulement autour de l'hôte ;
- les personnages et les zombies sont rafraîchis 60 fois par seconde chez les invités au lieu de 5, donc sans à-coups.

### La télémétrie

Le lanceur bloque les envois du jeu vers les serveurs de télémétrie et de rapports de plantage de l'éditeur (`undeadlabs.live`), à partir du moment où on clique « Héberger » ou « Rejoindre ». Un jeu modifié en mémoire n'a pas à envoyer de rapports faussés à l'éditeur.

## Limites et pièges connus

- **4 joueurs au maximum** (l'hôte et 3 invités).
- **Les mods `.pak` doivent être identiques chez tous les joueurs.** Le jeu ne vérifie rien à la connexion : chaque PC applique ses propres fichiers.
- Ne pas lancer le jeu en administrateur : le lanceur ne pourrait pas s'y attacher.
- Un invité qui a essayé de rejoindre un hôte qui n'écoutait pas encore doit relancer son jeu.
- **Antivirus** : le lanceur s'injecte dans un autre programme, ce que font aussi certains logiciels malveillants. Des antivirus le signaleront. Le code source est ici, vous pouvez le lire et construire le programme vous-même.
- L'interface du lanceur est en français.
- Journal : `%LOCALAPPDATA%\SOD2LAN\sod2lan.log`. Cocher « Debug » pour le détail.

## Risques

Vous utilisez cet outil à vos risques. Sur Steam, le jeu est connecté à votre compte Xbox pendant que le lanceur le modifie en mémoire. Le jeu n'a pas d'anti-triche et nous n'avons constaté aucune sanction, mais nous ne pouvons pas garantir qu'il n'y en aura jamais. L'outil est fourni sans aucune garantie.

## Comment ça marche

State of Decay 2 est construit sur Unreal Engine 4. Son pilote réseau, `UDaytonNetDriver`, hérite du pilote standard `UIpNetDriver` et ne surcharge que deux méthodes, qui branchent le service de relais comme simple couche de sockets. Le lanceur rebranche les sockets Windows ordinaires, fait écouter la partie solo de l'hôte, et fait exécuter chez l'invité l'équivalent de la commande `open <ip>`.

L'injection est faite avec [Frida](https://frida.re). Les adresses ci-dessous sont relatives au début de l'exe (ImageBase `0x140000000`) et ne valent que pour la version indiquée plus haut.

| Rôle | Point | Adresse relative | Action |
|---|---|---|---|
| Hôte et invité | `UDaytonNetDriver::GetSocketSubsystem` | `0x24ccd0` | renvoie le sous-système de sockets Windows (global `0x463b248`) |
| Hôte et invité | `UDaytonNetDriver::InitConnectionClass` | `0x24efa0` | appelle la version de base (`0x1e2ca70`, `UIpConnection`) |
| Hôte et invité | `TryGetSessionGameDifficulty` / `TryGetSessionGamePlayMode` | `0x4218b0` / `0x421a50` | renvoient une valeur vide (sinon erreur fatale sans session en ligne) |
| Hôte | contrôle PreLogin « Mismatch between net id and entity id » | `0x3ebdd6` | saut forcé : l'invité est accepté |
| Hôte | `UWorld::Listen` | `0x20b1540` | appelé une fois la partie solo chargée, port 7777 |
| Hôte | `APlayerController::SetPause` | `0x1f2a360` | la pause est refusée tant que l'écoute est ouverte |
| Hôte, Monde libre | `UTetherComponent::BeginPlay` | `0x7013fa` | l'invité n'est pas mis en laisse |
| Hôte, Monde libre | drapeau de `WorldComposition` (`+0x60`) | donnée | les tuiles du monde sont chargées autour de tous les joueurs |
| Hôte, Monde libre | `UActorChannel::ReplicateActor` | `0x1cd3500` | fréquence de mise à jour des personnages portée à 60 par seconde |
| Invité | `UGameEngine::Exec` | `0x205b620` | exécute `open <ip>` depuis le menu principal |

Fichiers :

- `src/sod2_lan.py` : la fenêtre du lanceur (Python, Tkinter) ;
- `src/host_listen.js` : script injecté chez l'hôte ;
- `src/client_open.js` : script injecté chez l'invité ;
- `src/engine_log.js` : recopie des journaux du moteur en mode Debug (jeu lancé avec `-log`) ;
- `src/block_telemetry.js` : blocage de la télémétrie.

## Lancer depuis les sources, ou construire le programme

Il faut Python 3.10 sous Windows.

```
pip install frida==17.8.2
python src\sod2_lan.py
```

Pour construire `SOD2-LAN.exe` (un seul fichier d'environ 52 Mo, Frida compris) :

```
pip install frida==17.8.2 pyinstaller==6.19.0
build.bat
```

## Adapter à une autre version du jeu

Les adresses changent à chaque version de l'exe. Pour chaque point du tableau, il faut retrouver la fonction dans le nouvel exe et mettre à jour l'adresse et la garde d'octets dans les tables `SIG` au début de `host_listen.js` et de `client_open.js`. Les noms de fonctions du tableau et les chaînes de caractères du jeu (par exemple « Mismatch between net id and entity id ») servent de points de repère dans un désassembleur.

## Crédits

Projet de sebh974, pour jouer entre amis depuis La Réunion. L'analyse du jeu et le code ont été réalisés en grande partie avec Claude (Anthropic), sur plusieurs mois d'essais.

Licence MIT : voir [LICENSE](LICENSE).
