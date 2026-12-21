//BACKEND ET REGLES
"use strict";

const crypto = require("crypto");

const FORMULES_ABONNEMENT = Object.freeze({
    pepele: Object.freeze({
        code: "pepele",
        nom: "PEPELE",
        prixFC: 650,
        dureeJours: 3,
        description: "Achats multiples pendant 3 jours."
    }),
    selekele: Object.freeze({
        code: "selekele",
        nom: "SELEKELE",
        prixFC: 2250,
        dureeJours: 15,
        description: "Achats multiples pendant 15 jours."
    })
});

function dateISO(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function creerModuleAbonnements({
    app,
    pool,
    exigerAuthentification,
    verifierOrigineNavigateur
}) {
    if (!app || !pool || !exigerAuthentification || !verifierOrigineNavigateur) {
        throw new Error("Configuration incomplète du module d'abonnements CLIC.");
    }

    function presenterAbonnement(ligne) {
        return {
            id: Number(ligne.id),
            reference: ligne.reference_publique,
            formuleCode: ligne.formule_code,
            formuleNom: FORMULES_ABONNEMENT[ligne.formule_code]?.nom || ligne.formule_code,
            montantFC: Number(ligne.montant_fc),
            dureeJours: Number(ligne.duree_jours),
            statut: ligne.statut,
            dateDebut: dateISO(ligne.date_debut),
            dateFin: dateISO(ligne.date_fin),
            dateCreation: dateISO(ligne.date_creation),
            paiementStatut: ligne.paiement_statut || "en_attente"
        };
    }

    async function initialiserTables() {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS abonnements_utilisateurs (
                id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
                utilisateur_id BIGINT UNSIGNED NOT NULL,
                reference_publique CHAR(36) NOT NULL,
                formule_code VARCHAR(20) NOT NULL,
                montant_fc INT UNSIGNED NOT NULL,
                duree_jours SMALLINT UNSIGNED NOT NULL,
                statut ENUM(
                    'en_attente_paiement',
                    'actif',
                    'expire',
                    'annule',
                    'paiement_echoue'
                ) NOT NULL DEFAULT 'en_attente_paiement',
                date_debut DATETIME NULL,
                date_fin DATETIME NULL,
                date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                    ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (id),
                UNIQUE KEY uq_abonnements_reference (reference_publique),
                KEY idx_abonnements_utilisateur_statut (utilisateur_id, statut, date_fin),
                CONSTRAINT fk_abonnements_utilisateur
                    FOREIGN KEY (utilisateur_id)
                    REFERENCES utilisateurs (id)
                    ON UPDATE CASCADE
                    ON DELETE CASCADE
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS paiements_abonnements (
                id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
                abonnement_id BIGINT UNSIGNED NOT NULL,
                reference_interne CHAR(36) NOT NULL,
                fournisseur VARCHAR(50) NULL,
                reference_fournisseur VARCHAR(190) NULL,
                montant_fc INT UNSIGNED NOT NULL,
                statut ENUM('en_attente', 'confirme', 'echoue', 'annule')
                    NOT NULL DEFAULT 'en_attente',
                date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                date_confirmation DATETIME NULL,
                date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                    ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (id),
                UNIQUE KEY uq_paiement_abonnement_reference (reference_interne),
                UNIQUE KEY uq_paiement_fournisseur_reference (fournisseur, reference_fournisseur),
                KEY idx_paiements_abonnement (abonnement_id, statut),
                CONSTRAINT fk_paiements_abonnement
                    FOREIGN KEY (abonnement_id)
                    REFERENCES abonnements_utilisateurs (id)
                    ON UPDATE CASCADE
                    ON DELETE CASCADE
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);

        // Migration sans perte : les anciennes commandes deviennent des ventes uniques.
        const [colonnes] = await pool.execute(
            `SELECT COLUMN_NAME
             FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = 'commandes'
               AND COLUMN_NAME IN ('mode_achat', 'abonnement_id')`
        );
        const nomsColonnes = new Set(colonnes.map(item => item.COLUMN_NAME));

        if (!nomsColonnes.has("mode_achat")) {
            await pool.query(`
                ALTER TABLE commandes
                ADD COLUMN mode_achat ENUM('vente_unique', 'abonnement')
                    NOT NULL DEFAULT 'vente_unique'
            `);
        }

        if (!nomsColonnes.has("abonnement_id")) {
            await pool.query(`
                ALTER TABLE commandes
                ADD COLUMN abonnement_id BIGINT UNSIGNED NULL
            `);
        }

        const [indexExistants] = await pool.execute(
            `SELECT INDEX_NAME
             FROM INFORMATION_SCHEMA.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = 'commandes'
               AND INDEX_NAME = 'idx_commandes_regle_achat'`
        );

        if (indexExistants.length === 0) {
            await pool.query(`
                CREATE INDEX idx_commandes_regle_achat
                ON commandes (utilisateur_id, offre_id, date_creation, mode_achat, statut)
            `);
        }

        const [indexAbonnement] = await pool.execute(
            `SELECT INDEX_NAME
             FROM INFORMATION_SCHEMA.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = 'commandes'
               AND INDEX_NAME = 'idx_commandes_abonnement'`
        );

        if (indexAbonnement.length === 0) {
            await pool.query(`
                CREATE INDEX idx_commandes_abonnement
                ON commandes (abonnement_id)
            `);
        }

        console.log("[MYSQL] Tables abonnements_utilisateurs / paiements_abonnements vérifiées.");
        console.log("[MYSQL] Colonnes de suivi achat vérifiées dans commandes.");
    }

    async function obtenirAbonnementActif(db, utilisateurId, verrouiller = false) {
        await db.execute(
            `UPDATE abonnements_utilisateurs
             SET statut = 'expire'
             WHERE utilisateur_id = ?
               AND statut = 'actif'
               AND date_fin IS NOT NULL
               AND date_fin <= NOW()`,
            [utilisateurId]
        );

        const suffixeVerrou = verrouiller ? " FOR UPDATE" : "";
        const [lignes] = await db.execute(
            `SELECT id, utilisateur_id, reference_publique, formule_code,
                    montant_fc, duree_jours, statut, date_debut, date_fin,
                    date_creation
             FROM abonnements_utilisateurs
             WHERE utilisateur_id = ?
               AND statut = 'actif'
               AND date_debut <= NOW()
               AND date_fin > NOW()
             ORDER BY date_fin DESC, id DESC
             LIMIT 1${suffixeVerrou}`,
            [utilisateurId]
        );

        return lignes[0] || null;
    }

    async function obtenirBornesJourKinshasa(db) {
        // Les DATETIME sont stockés dans le fuseau de la session MySQL.
        // On calcule les limites du jour civil de Kinshasa (UTC+1), puis on
        // reconvertit les bornes vers le fuseau de la session pour comparer
        // directement date_creation et conserver l'usage des index.
        const [lignes] = await db.execute(`
            SELECT
                DATE_FORMAT(
                    CONVERT_TZ(
                        CAST(DATE(CONVERT_TZ(NOW(), @@session.time_zone, '+01:00')) AS DATETIME),
                        '+01:00', @@session.time_zone
                    ), '%Y-%m-%d %H:%i:%s'
                ) AS debut,
                DATE_FORMAT(
                    CONVERT_TZ(
                        CAST(DATE_ADD(
                            DATE(CONVERT_TZ(NOW(), @@session.time_zone, '+01:00')),
                            INTERVAL 1 DAY
                        ) AS DATETIME),
                        '+01:00', @@session.time_zone
                    ), '%Y-%m-%d %H:%i:%s'
                ) AS fin
        `);

        const bornes = lignes[0] || {};
        return bornes.debut && bornes.fin
            ? { debut: bornes.debut, fin: bornes.fin }
            : null;
    }

    async function achatUniqueDejaEffectue(db, utilisateurId, offreId) {
        const bornes = await obtenirBornesJourKinshasa(db);
        let conditionJour;
        let valeurs;

        if (bornes) {
            conditionJour = "c.date_creation >= ? AND c.date_creation < ?";
            valeurs = [utilisateurId, offreId, bornes.debut, bornes.fin];
        } else {
            // Repli pour les installations MySQL sans tables de fuseaux horaires.
            // Dans ce cas, CURDATE() utilise le fuseau configuré sur MySQL.
            conditionJour = "DATE(c.date_creation) = CURDATE()";
            valeurs = [utilisateurId, offreId];
        }

        const [lignes] = await db.execute(
            `SELECT c.id
             FROM commandes c
             WHERE c.utilisateur_id = ?
               AND c.offre_id = ?
               AND c.mode_achat = 'vente_unique'
               AND c.statut IN ('en_attente', 'en_cours', 'terminee')
               AND ${conditionJour}
             ORDER BY c.id DESC
             LIMIT 1`,
            valeurs
        );

        return lignes.length > 0;
    }

    async function obtenirEtatAbonnement(utilisateurId) {
        await pool.execute(
            `UPDATE abonnements_utilisateurs
             SET statut = 'expire'
             WHERE utilisateur_id = ?
               AND statut = 'actif'
               AND date_fin IS NOT NULL
               AND date_fin <= NOW()`,
            [utilisateurId]
        );

        const [lignes] = await pool.execute(
            `SELECT
                a.id, a.utilisateur_id, a.reference_publique,
                a.formule_code, a.montant_fc, a.duree_jours,
                a.statut, a.date_debut, a.date_fin, a.date_creation,
                p.statut AS paiement_statut
             FROM abonnements_utilisateurs a
             LEFT JOIN paiements_abonnements p ON p.abonnement_id = a.id
             WHERE a.utilisateur_id = ?
             ORDER BY a.id DESC
             LIMIT 12`,
            [utilisateurId]
        );

        const subscriptions = lignes.map(presenterAbonnement);
        return {
            active: subscriptions.find(item => item.statut === "actif") || null,
            pending: subscriptions.find(item => item.statut === "en_attente_paiement") || null,
            history: subscriptions
        };
    }

    app.get("/api/subscriptions/plans", exigerAuthentification, (req, res) => {
        return res.json({
            success: true,
            plans: Object.values(FORMULES_ABONNEMENT).map(formule => ({ ...formule }))
        });
    });

    app.get("/api/subscriptions", exigerAuthentification, async (req, res) => {
        try {
            const etat = await obtenirEtatAbonnement(req.utilisateur.id);
            return res.json({ success: true, ...etat });
        } catch (error) {
            console.error("[ABONNEMENTS] Lecture impossible :", error.message);
            return res.status(500).json({
                success: false,
                message: "Impossible de consulter vos abonnements."
            });
        }
    });

    app.post(
        "/api/subscriptions",
        verifierOrigineNavigateur,
        exigerAuthentification,
        async (req, res) => {
            const codeFormule = String(req.body.planCode || "").trim().toLowerCase();
            const formule = FORMULES_ABONNEMENT[codeFormule];

            if (!formule) {
                return res.status(400).json({
                    success: false,
                    message: "Formule d'abonnement inconnue."
                });
            }

            let connexion;
            try {
                connexion = await pool.getConnection();
                await connexion.beginTransaction();

                // Le verrou par utilisateur sérialise souscription et commandes.
                await connexion.execute(
                    "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
                    [req.utilisateur.id]
                );

                const actif = await obtenirAbonnementActif(
                    connexion,
                    req.utilisateur.id,
                    true
                );

                if (actif) {
                    await connexion.rollback();
                    return res.status(409).json({
                        success: false,
                        code: "ABONNEMENT_DEJA_ACTIF",
                        message: `Votre formule ${FORMULES_ABONNEMENT[actif.formule_code]?.nom || actif.formule_code} est déjà active jusqu'à sa date d'expiration.`
                    });
                }

                const [attentes] = await connexion.execute(
                    `SELECT id
                     FROM abonnements_utilisateurs
                     WHERE utilisateur_id = ?
                       AND statut = 'en_attente_paiement'
                     ORDER BY id DESC
                     LIMIT 1
                     FOR UPDATE`,
                    [req.utilisateur.id]
                );

                if (attentes.length > 0) {
                    await connexion.rollback();
                    return res.status(409).json({
                        success: false,
                        code: "SOUSCRIPTION_EN_ATTENTE",
                        message: "Vous avez déjà une demande de souscription en attente de paiement. Consultez ou annulez cette demande avant d'en créer une autre."
                    });
                }

                const referencePublique = crypto.randomUUID();
                const referencePaiement = crypto.randomUUID();

                const [creation] = await connexion.execute(
                    `INSERT INTO abonnements_utilisateurs (
                        utilisateur_id, reference_publique, formule_code,
                        montant_fc, duree_jours, statut
                     ) VALUES (?, ?, ?, ?, ?, 'en_attente_paiement')`,
                    [
                        req.utilisateur.id,
                        referencePublique,
                        formule.code,
                        formule.prixFC,
                        formule.dureeJours
                    ]
                );

                await connexion.execute(
                    `INSERT INTO paiements_abonnements (
                        abonnement_id, reference_interne, montant_fc, statut
                     ) VALUES (?, ?, ?, 'en_attente')`,
                    [creation.insertId, referencePaiement, formule.prixFC]
                );

                await connexion.commit();

                return res.status(201).json({
                    success: true,
                    message: "Demande de souscription enregistrée. Le paiement en ligne n'est pas encore raccordé ; votre abonnement reste inactif.",
                    subscription: {
                        id: Number(creation.insertId),
                        reference: referencePublique,
                        formuleCode: formule.code,
                        formuleNom: formule.nom,
                        montantFC: formule.prixFC,
                        dureeJours: formule.dureeJours,
                        statut: "en_attente_paiement",
                        dateDebut: null,
                        dateFin: null
                    },
                    payment: {
                        referenceInterne: referencePaiement,
                        montantFC: formule.prixFC,
                        statut: "en_attente",
                        fournisseur: null,
                        pretPourPaiementEnLigne: false
                    }
                });

            } catch (error) {
                if (connexion) await connexion.rollback();
                console.error("[ABONNEMENTS] Création impossible :", error.message);
                return res.status(500).json({
                    success: false,
                    message: "Impossible d'enregistrer votre demande de souscription."
                });
            } finally {
                if (connexion) connexion.release();
            }
        }
    );

    app.post(
        "/api/subscriptions/:id/cancel",
        verifierOrigineNavigateur,
        exigerAuthentification,
        async (req, res) => {
            const id = Number(req.params.id);
            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    success: false,
                    message: "Identifiant de souscription invalide."
                });
            }

            let connexion;
            try {
                connexion = await pool.getConnection();
                await connexion.beginTransaction();
                await connexion.execute(
                    "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
                    [req.utilisateur.id]
                );

                const [lignes] = await connexion.execute(
                    `SELECT id
                     FROM abonnements_utilisateurs
                     WHERE id = ?
                       AND utilisateur_id = ?
                       AND statut = 'en_attente_paiement'
                     LIMIT 1
                     FOR UPDATE`,
                    [id, req.utilisateur.id]
                );

                if (lignes.length === 0) {
                    await connexion.rollback();
                    return res.status(404).json({
                        success: false,
                        message: "Demande de souscription introuvable ou déjà traitée."
                    });
                }

                await connexion.execute(
                    `UPDATE abonnements_utilisateurs
                     SET statut = 'annule'
                     WHERE id = ? AND utilisateur_id = ?`,
                    [id, req.utilisateur.id]
                );

                await connexion.execute(
                    `UPDATE paiements_abonnements
                     SET statut = 'annule'
                     WHERE abonnement_id = ? AND statut = 'en_attente'`,
                    [id]
                );

                await connexion.commit();
                return res.json({
                    success: true,
                    message: "Demande de souscription annulée. Aucun abonnement n'a été activé."
                });

            } catch (error) {
                if (connexion) await connexion.rollback();
                console.error("[ABONNEMENTS] Annulation impossible :", error.message);
                return res.status(500).json({
                    success: false,
                    message: "Impossible d'annuler cette demande de souscription."
                });
            } finally {
                if (connexion) connexion.release();
            }
        }
    );

    app.get("/api/purchases/eligibility", exigerAuthentification, async (req, res) => {
        const codeOffre = String(req.query.offerId || "").trim();
        if (!codeOffre) {
            return res.status(400).json({
                success: false,
                message: "L'identifiant de l'offre est obligatoire."
            });
        }

        try {
            const [offres] = await pool.execute(
                `SELECT id, code
                 FROM offres
                 WHERE code = ? AND actif = TRUE
                 LIMIT 1`,
                [codeOffre]
            );

            if (offres.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: "Cette offre n'est plus disponible."
                });
            }

            const abonnement = await obtenirAbonnementActif(pool, req.utilisateur.id);
            if (abonnement) {
                return res.json({
                    success: true,
                    allowed: true,
                    modeAchat: "abonnement",
                    subscription: {
                        formuleCode: abonnement.formule_code,
                        formuleNom: FORMULES_ABONNEMENT[abonnement.formule_code]?.nom || abonnement.formule_code,
                        dateFin: dateISO(abonnement.date_fin)
                    },
                    message: "Votre abonnement actif autorise les achats multiples pendant sa période de validité."
                });
            }

            const dejaAchetee = await achatUniqueDejaEffectue(
                pool,
                req.utilisateur.id,
                offres[0].id
            );

            return res.json({
                success: true,
                allowed: !dejaAchetee,
                modeAchat: "vente_unique",
                subscription: null,
                dejaAcheteeAujourdHui: dejaAchetee,
                message: dejaAchetee
                    ? "Cette offre a déjà été achetée aujourd'hui. Sans abonnement, elle ne peut être achetée qu'une seule fois par jour."
                    : "Cette offre est disponible en vente unique : un achat de cette même offre est autorisé par jour."
            });

        } catch (error) {
            console.error("[ACHATS] Vérification des droits impossible :", error.message);
            return res.status(500).json({
                success: false,
                message: "Impossible de vérifier votre droit d'achat. Réessayez."
            });
        }
    });

    // À appeler uniquement depuis un webhook de paiement dont la signature,
    // le montant, la devise et la référence ont été vérifiés côté serveur.
    // Cette fonction n'est volontairement exposée par aucune route publique.
    async function confirmerPaiementAbonnement({
        referenceInterne,
        referenceFournisseur,
        fournisseur,
        montantFC
    }) {
        if (!referenceInterne || !referenceFournisseur || !fournisseur) {
            throw new Error("Références de paiement incomplètes.");
        }

        let connexion;
        try {
            connexion = await pool.getConnection();
            await connexion.beginTransaction();

            // Lire d'abord l'identifiant du compte sans verrou, puis verrouiller
            // le compte avant les lignes abonnement/paiement. Cet ordre est le
            // même que POST /api/orders et POST /api/subscriptions : il évite
            // les interblocages entre commande et confirmation de paiement.
            const [references] = await connexion.execute(
                `SELECT a.utilisateur_id
                 FROM paiements_abonnements p
                 INNER JOIN abonnements_utilisateurs a ON a.id = p.abonnement_id
                 WHERE p.reference_interne = ?
                 LIMIT 1`,
                [String(referenceInterne)]
            );

            if (references.length === 0) {
                throw new Error("Référence de paiement CLIC introuvable.");
            }

            await connexion.execute(
                "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
                [references[0].utilisateur_id]
            );

            const [paiements] = await connexion.execute(
                `SELECT
                    p.id AS paiement_id,
                    p.abonnement_id,
                    p.montant_fc,
                    p.fournisseur,
                    p.reference_fournisseur,
                    p.statut AS paiement_statut,
                    a.utilisateur_id,
                    a.duree_jours,
                    a.statut AS abonnement_statut
                 FROM paiements_abonnements p
                 INNER JOIN abonnements_utilisateurs a ON a.id = p.abonnement_id
                 WHERE p.reference_interne = ?
                 LIMIT 1
                 FOR UPDATE`,
                [String(referenceInterne)]
            );

            const paiement = paiements[0];
            if (Number(montantFC) !== Number(paiement.montant_fc)) {
                throw new Error("Le montant confirmé ne correspond pas au montant attendu.");
            }

            if (paiement.paiement_statut === "confirme") {
                // Un webhook répété identique ne doit jamais prolonger ou
                // réactiver un abonnement déjà arrivé à expiration.
                if (
                    String(paiement.fournisseur || "") !== String(fournisseur).slice(0, 50) ||
                    String(paiement.reference_fournisseur || "") !== String(referenceFournisseur).slice(0, 190)
                ) {
                    throw new Error("Cette référence CLIC a déjà été confirmée avec une autre référence fournisseur.");
                }
                await connexion.commit();
                return { success: true, alreadyConfirmed: true, abonnementId: Number(paiement.abonnement_id) };
            }

            if (
                paiement.paiement_statut !== "en_attente" ||
                paiement.abonnement_statut !== "en_attente_paiement"
            ) {
                throw new Error("Cette demande de souscription n'est plus payable.");
            }

            await connexion.execute(
                `UPDATE paiements_abonnements
                 SET fournisseur = ?,
                     reference_fournisseur = ?,
                     statut = 'confirme',
                     date_confirmation = NOW()
                 WHERE id = ?`,
                [
                    String(fournisseur).slice(0, 50),
                    String(referenceFournisseur).slice(0, 190),
                    paiement.paiement_id
                ]
            );

            await connexion.execute(
                `UPDATE abonnements_utilisateurs
                 SET statut = 'actif',
                     date_debut = NOW(),
                     date_fin = DATE_ADD(NOW(), INTERVAL duree_jours DAY)
                 WHERE id = ?
                   AND statut = 'en_attente_paiement'`,
                [paiement.abonnement_id]
            );

            await connexion.commit();
            return {
                success: true,
                alreadyConfirmed: false,
                abonnementId: Number(paiement.abonnement_id)
            };

        } catch (error) {
            if (connexion) await connexion.rollback();
            throw error;
        } finally {
            if (connexion) connexion.release();
        }
    }

    return {
        initialiserTables,
        obtenirAbonnementActif,
        achatUniqueDejaEffectue,
        confirmerPaiementAbonnement
    };
}

module.exports = creerModuleAbonnements;
