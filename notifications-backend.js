"use strict";

const crypto = require("crypto");

const CATEGORIES = new Set(["alerte", "rappel", "confirmation", "information"]);

function creerModuleNotifications({ app, pool, exigerAuthentification, verifierOrigineNavigateur }) {
    if (!app || !pool || !exigerAuthentification || !verifierOrigineNavigateur) {
        throw new Error("Configuration incomplète du centre de notifications CLIC.");
    }

    async function initialiserTables() {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS notifications_utilisateurs (
                id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
                utilisateur_id BIGINT UNSIGNED NOT NULL,
                categorie ENUM('alerte', 'rappel', 'confirmation', 'information') NOT NULL,
                titre VARCHAR(140) NOT NULL,
                resume VARCHAR(260) NOT NULL,
                message TEXT NOT NULL,
                icone VARCHAR(32) NOT NULL DEFAULT 'info',
                cle_evenement VARCHAR(190) NULL,
                date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                date_lecture DATETIME NULL,
                PRIMARY KEY (id),
                UNIQUE KEY uq_notifications_utilisateur_evenement (utilisateur_id, cle_evenement),
                KEY idx_notifications_utilisateur_date (utilisateur_id, date_creation),
                KEY idx_notifications_utilisateur_non_lues (utilisateur_id, date_lecture, categorie),
                CONSTRAINT fk_notifications_utilisateur
                    FOREIGN KEY (utilisateur_id)
                    REFERENCES utilisateurs (id)
                    ON UPDATE CASCADE
                    ON DELETE CASCADE
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    }

    async function creerNotification({
        utilisateurId,
        categorie,
        titre,
        resume,
        message,
        icone = "info",
        cleEvenement = null
    }) {
        const userId = Number(utilisateurId);
        if (!Number.isSafeInteger(userId) || userId <= 0 || !CATEGORIES.has(categorie)) return false;

        const valeurs = {
            titre: String(titre || "Notification CLIC").trim().slice(0, 140),
            resume: String(resume || "").trim().slice(0, 260),
            message: String(message || resume || "").trim().slice(0, 12000),
            icone: String(icone || "info").trim().slice(0, 32),
            cleEvenement: cleEvenement ? String(cleEvenement).slice(0, 190) : null
        };
        if (!valeurs.titre || !valeurs.resume || !valeurs.message) return false;

        try {
            const [resultat] = await pool.execute(
                `INSERT IGNORE INTO notifications_utilisateurs
                    (utilisateur_id, categorie, titre, resume, message, icone, cle_evenement)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [userId, categorie, valeurs.titre, valeurs.resume, valeurs.message, valeurs.icone, valeurs.cleEvenement]
            );
            return Number(resultat.affectedRows) === 1;
        } catch (error) {
            // Une panne de notification ne doit jamais empêcher une confirmation
            // de paiement ou provoquer une nouvelle tentative de webhook.
            console.error("[CLIC NOTIFICATIONS] Insertion impossible :", error.message);
            return false;
        }
    }

    async function notifierBienvenue(utilisateurId) {
        return creerNotification({
            utilisateurId,
            categorie: "information",
            titre: "Bienvenue sur CLIC",
            resume: "Votre compte est créé. Votre espace CLIC est prêt.",
            message: "Bienvenue sur CLIC.\n\nPour effectuer une recharge, choisissez le réseau du numéro destinataire, sélectionnez le service et l'offre, puis vérifiez soigneusement le numéro avant de poursuivre. Le paiement est confirmé par le prestataire avant que la commande soit transmise au traitement.\n\nVous retrouverez ici les confirmations, rappels, alertes et informations importantes concernant votre compte.",
            icone: "info",
            cleEvenement: "welcome:account:v1"
        });
    }

    async function notifierCommande(commandeId, { success, statut = "echoue" } = {}) {
        try {
            const [rows] = await pool.execute(
                `SELECT utilisateur_id, telephone_destinataire, code_offre_enregistre,
                        prix_vente_fc, mode_achat
                 FROM commandes
                 WHERE id = ?
                 LIMIT 1`,
                [Number(commandeId)]
            );
            if (!rows.length) return false;
            const commande = rows[0];
            const offre = String(commande.code_offre_enregistre || "votre offre");
            const telephone = String(commande.telephone_destinataire || "");
            const montant = Number(commande.prix_vente_fc || 0).toLocaleString("fr-FR");

            if (success) {
                return creerNotification({
                    utilisateurId: commande.utilisateur_id,
                    categorie: "confirmation",
                    titre: "Paiement confirmé",
                    resume: `Le paiement de ${montant} FC pour ${offre} a été confirmé.`,
                    message: `Votre paiement a été confirmé par OPTgateway.\n\nOffre : ${offre}\nNuméro destinataire : ${telephone}\nMontant : ${montant} FC\n\nLa commande est maintenant débloquée et transmise au traitement CLIC. Cette notification confirme le paiement ; elle ne remplace pas le statut final de livraison de la recharge.`,
                    icone: "check",
                    cleEvenement: `commande:${commandeId}:paiement:confirme`
                });
            }

            const annule = statut === "annule";
            return creerNotification({
                utilisateurId: commande.utilisateur_id,
                categorie: "alerte",
                titre: annule ? "Paiement annulé" : "Paiement non abouti",
                resume: annule
                    ? `Le paiement de votre offre ${offre} a été annulé.`
                    : `Le paiement de votre offre ${offre} n'a pas été confirmé.`,
                message: `Le paiement relatif à cette commande n'a pas été confirmé par OPTgateway.\n\nOffre : ${offre}\nNuméro destinataire : ${telephone}\nMontant : ${montant} FC\n\nAucune tâche de recharge n'est lancée pour cette commande. Vous pouvez vérifier son état avant de recommencer un achat.`,
                icone: "alert",
                cleEvenement: `commande:${commandeId}:paiement:${statut}`
            });
        } catch (error) {
            console.error("[CLIC NOTIFICATIONS] Lecture de commande impossible :", error.message);
            return false;
        }
    }

    async function notifierAbonnement(abonnementId, { success, statut = "echoue" } = {}) {
        try {
            const [rows] = await pool.execute(
                `SELECT utilisateur_id, formule_code, montant_fc, duree_jours, date_fin
                 FROM abonnements_utilisateurs
                 WHERE id = ?
                 LIMIT 1`,
                [Number(abonnementId)]
            );
            if (!rows.length) return false;
            const abonnement = rows[0];
            const formule = String(abonnement.formule_code || "abonnement").toUpperCase();
            const montant = Number(abonnement.montant_fc || 0).toLocaleString("fr-FR");
            const dateFin = abonnement.date_fin
                ? new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeStyle: "short" }).format(new Date(abonnement.date_fin))
                : "date indisponible";

            if (success) {
                return creerNotification({
                    utilisateurId: abonnement.utilisateur_id,
                    categorie: "confirmation",
                    titre: "Abonnement activé",
                    resume: `Votre formule ${formule} est activée pour ${abonnement.duree_jours} jours.`,
                    message: `Le paiement de votre formule ${formule} (${montant} FC) a été confirmé par OPTgateway.\n\nVotre abonnement est actif.\nDurée : ${abonnement.duree_jours} jours\nFin de validité prévue : ${dateFin}\n\nVous pouvez désormais bénéficier des achats multiples pendant la période de validité de cette formule.`,
                    icone: "check",
                    cleEvenement: `abonnement:${abonnementId}:paiement:confirme`
                });
            }

            const annule = statut === "annule";
            return creerNotification({
                utilisateurId: abonnement.utilisateur_id,
                categorie: "alerte",
                titre: annule ? "Souscription annulée" : "Paiement de l'abonnement non abouti",
                resume: annule
                    ? `Votre demande de formule ${formule} a été annulée.`
                    : `Le paiement de votre formule ${formule} n'a pas été confirmé.`,
                message: `La demande de souscription ${formule} n'a pas abouti.\n\nMontant : ${montant} FC\nDurée prévue : ${abonnement.duree_jours} jours\n\nAucun abonnement n'a été activé. Vous pouvez consulter l'état de votre demande dans Paramètres > Mon abonnement.`,
                icone: "alert",
                cleEvenement: `abonnement:${abonnementId}:paiement:${statut}`
            });
        } catch (error) {
            console.error("[CLIC NOTIFICATIONS] Lecture d'abonnement impossible :", error.message);
            return false;
        }
    }

    async function notifierVenteUniqueBloquee(utilisateurId, offreId, codeOffre) {
        let jour = new Date().toISOString().slice(0, 10);
        try {
            const [rows] = await pool.query("SELECT DATE_FORMAT(CURRENT_DATE(), '%Y-%m-%d') AS jour");
            if (rows[0]?.jour) jour = rows[0].jour;
        } catch (_) { /* conserver la date UTC en secours */ }

        return creerNotification({
            utilisateurId,
            categorie: "rappel",
            titre: "Limite de vente unique atteinte",
            resume: `L'offre ${String(codeOffre || offreId)} a déjà été achetée aujourd'hui.`,
            message: `Vous avez déjà acheté cette offre aujourd'hui. Sans abonnement actif, une même offre est limitée à un achat par jour.\n\nPour effectuer plusieurs achats de la même offre pendant la journée, une formule PEPELE ou SELEKELE doit être active après confirmation de son paiement.`,
            icone: "clock",
            cleEvenement: `vente-unique:${String(offreId)}:${jour}`
        });
    }

    async function genererRappelsAbonnement(utilisateurId) {
        try {
            await pool.execute(
                `UPDATE abonnements_utilisateurs
                 SET statut = 'expire'
                 WHERE utilisateur_id = ?
                   AND statut = 'actif'
                   AND date_fin IS NOT NULL
                   AND date_fin <= NOW()`,
                [utilisateurId]
            );

            const [rows] = await pool.execute(
                `SELECT id, formule_code, duree_jours, date_fin,
                        DATE_FORMAT(date_fin, '%d/%m/%Y à %H:%i') AS date_fin_affichage,
                        TIMESTAMPDIFF(MINUTE, NOW(), date_fin) AS minutes_restantes,
                        statut
                 FROM abonnements_utilisateurs
                 WHERE utilisateur_id = ?
                   AND date_fin IS NOT NULL
                   AND (
                       (statut = 'actif' AND date_fin > NOW()
                           AND date_fin <= DATE_ADD(NOW(), INTERVAL 24 HOUR))
                       OR
                       (statut = 'expire' AND date_fin >= DATE_SUB(NOW(), INTERVAL 30 DAY))
                   )
                 ORDER BY id DESC
                 LIMIT 10`,
                [utilisateurId]
            );

            for (const abonnement of rows) {
                const formule = String(abonnement.formule_code || "abonnement").toUpperCase();
                const fin = abonnement.date_fin_affichage || "date indisponible";
                if (abonnement.statut === "actif") {
                    const minutes = Math.max(0, Number(abonnement.minutes_restantes || 0));
                    const palier = minutes <= 60 ? "1h" : minutes <= 360 ? "6h" : "24h";
                    const restant = minutes <= 60
                        ? "moins d'une heure"
                        : `${Math.ceil(minutes / 60)} heure(s)`;
                    await creerNotification({
                        utilisateurId,
                        categorie: "rappel",
                        titre: palier === "1h"
                            ? "Votre abonnement expire dans moins d'une heure"
                            : palier === "6h"
                                ? "Votre abonnement expire bientôt"
                                : "Votre abonnement arrive à échéance",
                        resume: `Il reste environ ${restant} à votre formule ${formule}.`,
                        message: `Votre formule ${formule} approche de sa fin de validité.\n\nTemps restant estimé au moment de ce rappel : ${restant}\nFin de validité : ${fin}\n\nAprès expiration, les règles de vente unique s'appliqueront de nouveau aux offres concernées.`,
                        icone: "clock",
                        cleEvenement: `abonnement:${abonnement.id}:rappel-expiration-${palier}`
                    });
                } else {
                    await creerNotification({
                        utilisateurId,
                        categorie: "rappel",
                        titre: "Votre abonnement a expiré",
                        resume: `La formule ${formule} a expiré le ${fin}.`,
                        message: `La période de validité de votre formule ${formule} est terminée.\n\nFin de validité : ${fin}\n\nLes achats multiples liés à cet abonnement ne sont plus disponibles. Sans nouvelle formule active, la règle de vente unique s'applique de nouveau.`,
                        icone: "clock",
                        cleEvenement: `abonnement:${abonnement.id}:expire`
                    });
                }
            }
        } catch (error) {
            console.error("[CLIC NOTIFICATIONS] Génération des rappels impossible :", error.message);
        }
    }

    function presenterNotification(row) {
        const dateBrute = row.date_creation;
        const date = dateBrute instanceof Date
            ? dateBrute.toISOString()
            : (() => {
                const texte = String(dateBrute || "");
                const dateParse = new Date(/Z$|[+-]\d{2}:?\d{2}$/.test(texte)
                    ? texte
                    : `${texte.replace(" ", "T")}Z`);
                return Number.isNaN(dateParse.getTime()) ? null : dateParse.toISOString();
            })();
        return {
            id: Number(row.id),
            categorie: row.categorie,
            titre: row.titre,
            resume: row.resume,
            message: row.message,
            icone: row.icone,
            dateCreation: date,
            lue: Boolean(row.date_lecture)
        };
    }

    app.get("/api/notifications", exigerAuthentification, async (req, res) => {
        const categorie = String(req.query.categorie || req.query.category || "").trim();
        if (categorie && !CATEGORIES.has(categorie)) {
            return res.status(400).json({ success: false, message: "Catégorie de notification invalide." });
        }
        try {
            await genererRappelsAbonnement(req.utilisateur.id);
            const [counts] = await pool.execute(
                `SELECT categorie,
                        COUNT(*) AS total,
                        SUM(CASE WHEN date_lecture IS NULL THEN 1 ELSE 0 END) AS non_lues
                 FROM notifications_utilisateurs
                 WHERE utilisateur_id = ?
                 GROUP BY categorie`,
                [req.utilisateur.id]
            );
            const unreadCounts = { alerte: 0, rappel: 0, confirmation: 0, information: 0 };
            counts.forEach(row => { unreadCounts[row.categorie] = Number(row.non_lues || 0); });

            const params = [req.utilisateur.id];
            let filtre = "";
            if (categorie) {
                filtre = " AND categorie = ?";
                params.push(categorie);
            }
            // TiDB renvoie ER_WRONG_ARGUMENTS (1210) lorsque la limite
            // est transmise comme paramètre préparé dans cette requête.
            // La limite est fixe et non contrôlée par l'utilisateur :
            // on l'inscrit donc directement dans le SQL.
            const [rows] = await pool.execute(
                `SELECT id, categorie, titre, resume, message, icone, date_creation, date_lecture
                 FROM notifications_utilisateurs
                 WHERE utilisateur_id = ?${filtre}
                 ORDER BY date_creation DESC, id DESC
                 LIMIT 100`,
                params
            );
            return res.json({
                success: true,
                notifications: rows.map(presenterNotification),
                unreadCounts,
                unreadTotal: Object.values(unreadCounts).reduce((total, count) => total + count, 0)
            });
        } catch (error) {
            // Journaliser les informations SQL côté serveur pour identifier
            // une table absente, une colonne manquante ou un refus de permission.
            // Ne jamais renvoyer le détail SQL au navigateur.
            console.error("[CLIC NOTIFICATIONS] GET impossible :", JSON.stringify({
                code: error && error.code ? String(error.code) : "UNKNOWN",
                errno: error && error.errno ? Number(error.errno) : null,
                sqlState: error && error.sqlState ? String(error.sqlState) : null,
                sqlMessage: error && error.sqlMessage ? String(error.sqlMessage).slice(0, 1000) : null,
                message: error && error.message ? String(error.message).slice(0, 1000) : "Erreur inconnue"
            }));
            return res.status(500).json({
                success: false,
                code: "NOTIFICATIONS_READ_FAILED",
                message: "Impossible de charger vos notifications. Vérifiez la table notifications_utilisateurs et les droits SQL du compte TiDB."
            });
        }
    });

    app.patch("/api/notifications/read-all", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
        const categorie = String(req.body.categorie || "").trim();
        if (categorie && !CATEGORIES.has(categorie)) {
            return res.status(400).json({ success: false, message: "Catégorie de notification invalide." });
        }
        try {
            const params = [req.utilisateur.id];
            let filtre = "";
            if (categorie) {
                filtre = " AND categorie = ?";
                params.push(categorie);
            }
            await pool.execute(
                `UPDATE notifications_utilisateurs
                 SET date_lecture = NOW()
                 WHERE utilisateur_id = ? AND date_lecture IS NULL${filtre}`,
                params
            );
            return res.json({ success: true, message: "Notifications marquées comme lues." });
        } catch (error) {
            console.error("[CLIC NOTIFICATIONS] Marquage global impossible :", error.message);
            return res.status(500).json({ success: false, message: "Impossible de mettre à jour les notifications." });
        }
    });

    app.patch("/api/notifications/:id/read", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
        const id = Number(req.params.id);
        if (!Number.isSafeInteger(id) || id <= 0) {
            return res.status(400).json({ success: false, message: "Identifiant de notification invalide." });
        }
        try {
            const [resultat] = await pool.execute(
                `UPDATE notifications_utilisateurs
                 SET date_lecture = COALESCE(date_lecture, NOW())
                 WHERE id = ? AND utilisateur_id = ?`,
                [id, req.utilisateur.id]
            );
            if (Number(resultat.affectedRows) === 0) {
                const [existantes] = await pool.execute(
                    `SELECT id FROM notifications_utilisateurs WHERE id = ? AND utilisateur_id = ? LIMIT 1`,
                    [id, req.utilisateur.id]
                );
                if (existantes.length === 0) {
                    return res.status(404).json({ success: false, message: "Notification introuvable." });
                }
            }
            return res.json({ success: true, message: "Notification marquée comme lue." });
        } catch (error) {
            console.error("[CLIC NOTIFICATIONS] Marquage individuel impossible :", error.message);
            return res.status(500).json({ success: false, message: "Impossible de mettre à jour cette notification." });
        }
    });

    // Canal interne de diffusion CLIC. Le secret reste uniquement côté serveur
    // (variable d'environnement) et ne doit jamais être publié dans le frontend.
    app.post("/api/admin/notifications/broadcast", verifierOrigineNavigateur, async (req, res) => {
        const attendu = String(process.env.CLIC_NOTIFICATIONS_ADMIN_KEY || "");
        const fourni = String(req.get("x-clic-admin-key") || "");
        const a = Buffer.from(attendu);
        const b = Buffer.from(fourni);
        if (!attendu || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            return res.status(401).json({ success: false, message: "Accès administrateur non autorisé." });
        }

        const titre = String(req.body.titre || "").trim();
        const resume = String(req.body.resume || "").trim();
        const message = String(req.body.message || "").trim();
        const broadcastId = String(req.body.broadcastId || "").trim();
        if (!titre || titre.length > 140 || !resume || resume.length > 260 ||
            !message || message.length > 12000 || !/^[a-zA-Z0-9._:-]{6,120}$/.test(broadcastId)) {
            return res.status(400).json({
                success: false,
                message: "Renseignez un titre, un résumé, un message et un broadcastId valide (6 à 120 caractères)."
            });
        }

        try {
            const [users] = await pool.execute("SELECT id FROM utilisateurs WHERE statut = 'actif'");
            let inserted = 0;
            const tailleLot = 250;
            for (let debut = 0; debut < users.length; debut += tailleLot) {
                const lot = users.slice(debut, debut + tailleLot);
                const placeholders = lot.map(() => "(?, 'information', ?, ?, ?, 'info', ?)").join(", ");
                const valeurs = [];
                for (const user of lot) {
                    valeurs.push(user.id, titre, resume, message, `broadcast:${broadcastId}`);
                }
                const [resultat] = await pool.execute(
                    `INSERT IGNORE INTO notifications_utilisateurs
                        (utilisateur_id, categorie, titre, resume, message, icone, cle_evenement)
                     VALUES ${placeholders}`,
                    valeurs
                );
                inserted += Number(resultat.affectedRows || 0);
            }
            return res.json({ success: true, destinataires: users.length, notificationsCreees: inserted });
        } catch (error) {
            console.error("[CLIC NOTIFICATIONS] Diffusion impossible :", error.message);
            return res.status(500).json({ success: false, message: "Impossible de diffuser cette information." });
        }
    });

    return {
        initialiserTables,
        creerNotification,
        notifierBienvenue,
        notifierCommande,
        notifierAbonnement,
        notifierVenteUniqueBloquee
    };
}

module.exports = creerModuleNotifications;
