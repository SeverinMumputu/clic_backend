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
    verifierOrigineNavigateur,
    getOptgateway,
    notifierAbonnement
}) {
    if (
        !app ||
        !pool ||
        !exigerAuthentification ||
        !verifierOrigineNavigateur ||
        typeof getOptgateway !== "function"
    ) {
        throw new Error("Configuration incomplète du module d'abonnements CLIC.");
    }

    function obtenirConfigurationCheckout(formule) {
        const client = getOptgateway();
        if (!client || typeof client.checkout?.sessions?.create !== "function") {
            return {
                erreur: "Le service de paiement OPTgateway n'est pas initialisé. Vérifiez OPTGATEWAY_KEY et le chargement du SDK sur Vercel."
            };
        }

        const urlRetourBrute = String(
            process.env.OPTGATEWAY_RETURN_URL ||
            String(process.env.FRONTEND_ORIGINS || "").split(",")[0] ||
            ""
        ).trim();

        let urlRetour;
        try {
            urlRetour = new URL(urlRetourBrute);
        } catch (_) {
            return {
                erreur: "OPTGATEWAY_RETURN_URL doit contenir une URL absolue valide vers le frontend CLIC."
            };
        }

        const estProduction =
            process.env.NODE_ENV === "production" ||
            process.env.VERCEL_ENV === "production";

        if (
            !["https:", "http:"].includes(urlRetour.protocol) ||
            (estProduction && urlRetour.protocol !== "https:")
        ) {
            return {
                erreur: "L'URL de retour OPTgateway doit utiliser HTTPS en production."
            };
        }

        const methodesAutorisees = new Set([
            "illicocash",
            "mobile_money",
            "card",
            "pepele"
        ]);
        const methodesConfigurees = String(process.env.OPTGATEWAY_METHODS || "")
            .split(",")
            .map(item => item.trim().toLowerCase())
            .filter(Boolean);

        if (
            methodesConfigurees.length === 0 ||
            methodesConfigurees.some(item => !methodesAutorisees.has(item))
        ) {
            return {
                erreur: "Configurez OPTGATEWAY_METHODS avec les moyens réellement actifs sur votre compte (illicocash, mobile_money, card, pepele)."
            };
        }

        // OPTgateway fixe un minimum de 1 000 CDF pour illicocash,
        // mobile_money et card. Sous ce seuil, seul pepele est proposé.
        const methodesPourMontant = Number(formule.prixFC) < 1000
            ? methodesConfigurees.filter(item => item === "pepele")
            : methodesConfigurees;

        if (methodesPourMontant.length === 0) {
            return {
                erreur: `${formule.nom} coûte ${formule.prixFC} CDF. OPTgateway exige au moins 1 000 CDF pour illicocash, mobile money et carte. Activez pepele pour ce montant ou augmentez le prix de cette formule.`,
                code: "MONTANT_SOUS_MINIMUM_OPTGATEWAY"
            };
        }

        const urlAnnulationBrute = String(process.env.OPTGATEWAY_CANCEL_URL || "").trim();
        let urlAnnulation = null;
        if (urlAnnulationBrute) {
            try {
                urlAnnulation = new URL(urlAnnulationBrute);
            } catch (_) {
                return { erreur: "OPTGATEWAY_CANCEL_URL doit être une URL absolue valide." };
            }
            if (
                !["https:", "http:"].includes(urlAnnulation.protocol) ||
                (estProduction && urlAnnulation.protocol !== "https:")
            ) {
                return { erreur: "OPTGATEWAY_CANCEL_URL doit utiliser HTTPS en production." };
            }
        }

        return {
            client,
            returnUrl: urlRetour.toString(),
            cancelUrl: urlAnnulation ? urlAnnulation.toString() : null,
            methods: methodesPourMontant
        };
    }

    async function creerSessionCheckout({
    configurationCheckout,
    formule,
    abonnementId,
    referencePublique,
    referencePaiement
}) {
    const donneesSession = {
        amount: String(formule.prixFC),
        currency: "CDF",
        reference: referencePaiement,
        description: `Abonnement CLIC ${formule.nom}`,
        methods: configurationCheckout.methods,
        return_url: configurationCheckout.returnUrl,
        expires_in_minutes: 60,
        metadata: {
            application: "CLIC",
            type: "subscription",
            subscription_id: String(abonnementId),
            subscription_reference: referencePublique
        }
    };

    if (configurationCheckout.cancelUrl) {
        donneesSession.cancel_url = configurationCheckout.cancelUrl;
    }

    // La référence est stable et unique. OPTGateway renvoie la même session
    // lorsqu'on redemande un Checkout avec cette même référence.
    const session = await configurationCheckout.client.checkout.sessions.create(
        donneesSession
    );

    const sessionId = String(session?.id || "").trim();
    const checkoutUrl = String(session?.url || "").trim();
    const statutSession = String(session?.status || "").trim().toLowerCase();

    if (!sessionId) {
        throw new Error("OPTgateway n'a pas retourné l'identifiant de la session de paiement.");
    }

    if (["expired", "cancelled", "canceled"].includes(statutSession)) {
        const erreur = new Error(
            "La session OPTgateway précédente est expirée ou annulée. CLIC va créer une nouvelle tentative de paiement."
        );
        erreur.code = "OPTGATEWAY_SESSION_CLOSED";
        throw erreur;
    }

    // Une session déjà complétée ne doit pas forcer le client à repayer.
    const alreadyCompleted = statutSession === "completed";

    if (!alreadyCompleted) {
        if (!checkoutUrl) {
            throw new Error("OPTgateway n'a pas retourné l'URL de paiement.");
        }

        let urlSession;
        try {
            urlSession = new URL(checkoutUrl);
        } catch (_) {
            throw new Error("OPTgateway a retourné une URL de paiement invalide.");
        }

        if (
            urlSession.protocol !== "https:" ||
            urlSession.hostname !== "pay.optgateway.com"
        ) {
            throw new Error("L'URL de paiement retournée par OPTgateway n'est pas une URL Checkout officielle sécurisée.");
        }
    }

    return {
        sessionId,
        checkoutUrl: checkoutUrl || null,
        status: statutSession || "unknown",
        alreadyCompleted
    };
}

    async function marquerDemandePaiementEchouee(abonnementId, referencePaiement) {
        // Ne jamais clôturer une tentative indéterminée : une erreur SQL survenue
        // avant la lecture de sa référence ne prouve pas que le paiement a échoué.
        if (!referencePaiement) return;

        let connexion;
        try {
            connexion = await pool.getConnection();
            await connexion.beginTransaction();

            const [references] = await connexion.execute(
                `SELECT a.utilisateur_id
                 FROM paiements_abonnements p
                 INNER JOIN abonnements_utilisateurs a ON a.id = p.abonnement_id
                 WHERE p.reference_interne = ? AND a.id = ?
                 LIMIT 1`,
                [referencePaiement, abonnementId]
            );

            if (references.length === 0) {
                await connexion.commit();
                return;
            }

            await connexion.execute(
                "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
                [references[0].utilisateur_id]
            );

            const [paiements] = await connexion.execute(
                `SELECT id, statut
                 FROM paiements_abonnements
                 WHERE abonnement_id = ? AND reference_interne = ?
                 LIMIT 1 FOR UPDATE`,
                [abonnementId, referencePaiement]
            );

            if (paiements.length > 0 && paiements[0].statut !== "confirme") {
                await connexion.execute(
                    `UPDATE paiements_abonnements
                     SET fournisseur = 'optgateway', statut = 'echoue'
                     WHERE id = ? AND statut = 'en_attente'`,
                    [paiements[0].id]
                );
            }

            const [attentes] = await connexion.execute(
                `SELECT id
                 FROM paiements_abonnements
                 WHERE abonnement_id = ? AND statut = 'en_attente'
                 LIMIT 1 FOR UPDATE`,
                [abonnementId]
            );

            if (attentes.length === 0) {
                await connexion.execute(
                    `UPDATE abonnements_utilisateurs
                     SET statut = 'paiement_echoue'
                     WHERE id = ?
                       AND statut IN ('en_attente_paiement', 'paiement_echoue', 'annule')`,
                    [abonnementId]
                );
            }

            await connexion.commit();
        } catch (error) {
            if (connexion) await connexion.rollback();
            console.error("[ABONNEMENTS] Impossible de clôturer la tentative OPTgateway :", error.message);
        } finally {
            if (connexion) connexion.release();
        }
    }

    // Crée un nouvel essai de paiement avec une NOUVELLE référence OPTgateway.
    // Une référence déjà utilisée renvoie toujours la même session chez OPTgateway ;
    // elle ne doit donc jamais être réutilisée après expiration/annulation.
    async function creerNouvelleTentativePaiement({
        utilisateurId,
        abonnementId,
        montantFC,
        referenceAClore = null
    }) {
        let connexion;
        try {
            connexion = await pool.getConnection();
            await connexion.beginTransaction();

            await connexion.execute(
                "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
                [utilisateurId]
            );

            const [abonnements] = await connexion.execute(
                `SELECT id, statut
                 FROM abonnements_utilisateurs
                 WHERE id = ? AND utilisateur_id = ?
                 LIMIT 1 FOR UPDATE`,
                [abonnementId, utilisateurId]
            );

            if (abonnements.length === 0) {
                throw new Error("Demande de souscription introuvable pour ce compte.");
            }

            if (["actif", "expire"].includes(abonnements[0].statut)) {
                throw new Error("Cette formule n'accepte plus de nouvelle tentative de paiement.");
            }

            if (referenceAClore) {
                await connexion.execute(
                    `UPDATE paiements_abonnements
                     SET statut = 'annule'
                     WHERE abonnement_id = ?
                       AND reference_interne = ?
                       AND statut = 'en_attente'`,
                    [abonnementId, referenceAClore]
                );
            }

            // Si une autre tentative est déjà ouverte, la réutiliser plutôt que
            // créer plusieurs sessions payables en parallèle pour la même formule.
            const [tentativesOuvertes] = await connexion.execute(
                `SELECT reference_interne
                 FROM paiements_abonnements
                 WHERE abonnement_id = ? AND statut = 'en_attente'
                 ORDER BY id DESC
                 LIMIT 1 FOR UPDATE`,
                [abonnementId]
            );

            if (tentativesOuvertes.length > 0) {
                await connexion.commit();
                return {
                    referencePaiement: tentativesOuvertes[0].reference_interne,
                    reused: true
                };
            }

            const nouvelleReference = crypto.randomUUID();

            await connexion.execute(
                `INSERT INTO paiements_abonnements (
                    abonnement_id, reference_interne, montant_fc, statut
                 ) VALUES (?, ?, ?, 'en_attente')`,
                [abonnementId, nouvelleReference, montantFC]
            );

            await connexion.execute(
                `UPDATE abonnements_utilisateurs
                 SET statut = 'en_attente_paiement'
                 WHERE id = ?
                   AND statut IN ('en_attente_paiement', 'paiement_echoue', 'annule')`,
                [abonnementId]
            );

            await connexion.commit();
            return { referencePaiement: nouvelleReference, reused: false };

        } catch (error) {
            if (connexion) await connexion.rollback();
            throw error;
        } finally {
            if (connexion) connexion.release();
        }
    }

    async function creerCheckoutAvecRotation({
        configurationCheckout,
        formule,
        abonnementId,
        referencePublique,
        referencePaiement,
        utilisateurId
    }) {
        let referenceCourante = referencePaiement;

        try {
            const session = await creerSessionCheckout({
                configurationCheckout,
                formule,
                abonnementId,
                referencePublique,
                referencePaiement: referenceCourante
            });

            return { ...session, referencePaiement: referenceCourante };

        } catch (error) {
            if (error.code !== "OPTGATEWAY_SESSION_CLOSED") {
                error.referencePaiement = referenceCourante;
                throw error;
            }

            const nouvelleTentative = await creerNouvelleTentativePaiement({
                utilisateurId,
                abonnementId,
                montantFC: formule.prixFC,
                referenceAClore: referenceCourante
            });
            referenceCourante = nouvelleTentative.referencePaiement;

            try {
                const session = await creerSessionCheckout({
                    configurationCheckout,
                    formule,
                    abonnementId,
                    referencePublique,
                    referencePaiement: referenceCourante
                });
                return { ...session, referencePaiement: referenceCourante };
            } catch (nouvelleErreur) {
                nouvelleErreur.referencePaiement = referenceCourante;
                throw nouvelleErreur;
            }
        }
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
            paiementStatut: ligne.paiement_statut || "en_attente",
            referencePaiement: ligne.reference_paiement || null,
            dateConfirmationPaiement: dateISO(ligne.date_confirmation_paiement),
            webhook: {
                notified: Boolean(ligne.webhook_event_id),
                eventId: ligne.webhook_event_id || null,
                eventType: ligne.webhook_event_type || null,
                processingStatus: ligne.webhook_statut || null,
                receivedAt: dateISO(ligne.webhook_date_reception)
            }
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
                KEY idx_paiements_abonnement_dernier (abonnement_id, id),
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
            conditionJour = "p.date_confirmation >= ? AND p.date_confirmation < ?";
            valeurs = [utilisateurId, offreId, bornes.debut, bornes.fin];
        } else {
            // Repli pour les installations MySQL sans tables de fuseaux horaires.
            // Le jour civil de Kinshasa reste à privilégier via obtenirBornesJourKinshasa().
            conditionJour = "DATE(p.date_confirmation) = CURDATE()";
            valeurs = [utilisateurId, offreId];
        }

        const [lignes] = await db.execute(
            `SELECT c.id
             FROM commandes c
             INNER JOIN paiements_commandes p
                ON p.commande_id = c.id
               AND p.statut = 'confirme'
               AND p.date_confirmation IS NOT NULL
             WHERE c.utilisateur_id = ?
               AND c.offre_id = ?
               AND c.mode_achat = 'vente_unique'
               AND ${conditionJour}
             ORDER BY p.date_confirmation DESC, c.id DESC
             LIMIT 1`,
            valeurs
        );

        // Une vente unique est consommée par le paiement confirmé,
        // jamais par le clic, la création de commande ou le résultat de Thor.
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

        // L'état métier d'un abonnement dépend des tables d'abonnements et de
        // paiements, pas de la table d'archive des webhooks. Cette dernière est
        // facultative pour l'affichage : une migration incomplète de
        // optgateway_webhook_events ne doit pas rendre illisible un abonnement.
        // La confirmation réelle reste enregistrée dans paiements_abonnements
        // par le traitement du webhook avant l'activation.
        const [lignes] = await pool.execute(
            `SELECT
                a.id, a.utilisateur_id, a.reference_publique,
                a.formule_code, a.montant_fc, a.duree_jours,
                a.statut, a.date_debut, a.date_fin, a.date_creation,
                p.statut AS paiement_statut,
                p.reference_interne AS reference_paiement,
                p.date_confirmation AS date_confirmation_paiement,
                NULL AS webhook_event_id,
                NULL AS webhook_event_type,
                NULL AS webhook_statut,
                NULL AS webhook_date_reception
             FROM abonnements_utilisateurs a
             LEFT JOIN (
                SELECT abonnement_id, MAX(id) AS dernier_paiement_id
                FROM paiements_abonnements
                GROUP BY abonnement_id
             ) dernier_paiement
                ON dernier_paiement.abonnement_id = a.id
             LEFT JOIN paiements_abonnements p
                ON p.id = dernier_paiement.dernier_paiement_id
             WHERE a.utilisateur_id = ?
             ORDER BY a.id DESC
             LIMIT 12`,
            [utilisateurId]
        );

        const subscriptions = lignes.map(presenterAbonnement);
        return {
            active: subscriptions.find(item => item.statut === "actif") || null,
            pending: subscriptions.find(item => item.statut === "en_attente_paiement") || null,
            retryable: subscriptions.find(item =>
                ["paiement_echoue", "annule"].includes(item.statut)
            ) || null,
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
            console.error("[ABONNEMENTS] Lecture impossible :", {
                message: error.message || "Erreur inconnue",
                code: error.code || "UNKNOWN",
                errno: error.errno || null,
                sqlState: error.sqlState || null,
                sqlMessage: error.sqlMessage || null
            });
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

            // Vérifier la disponibilité de la clé, du SDK, des moyens actifs
            // et de l'URL de retour AVANT de créer une demande en base.
            const configurationCheckout = obtenirConfigurationCheckout(formule);
            if (configurationCheckout.erreur) {
                const code = configurationCheckout.code || "OPTGATEWAY_NOT_CONFIGURED";
                console.error("[ABONNEMENTS] Checkout indisponible :", configurationCheckout.erreur);
                return res.status(code === "MONTANT_SOUS_MINIMUM_OPTGATEWAY" ? 422 : 503).json({
                    success: false,
                    code,
                    message: configurationCheckout.erreur
                });
            }

            let connexion;
            let abonnementId = null;
            let referencePublique = null;
            let referencePaiement = null;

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
                        message: "Vous avez déjà une demande de souscription en attente. Terminez le paiement ou annulez cette demande avant d'en créer une autre."
                    });
                }

                referencePublique = crypto.randomUUID();
                referencePaiement = crypto.randomUUID();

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
                abonnementId = Number(creation.insertId);

                await connexion.execute(
                    `INSERT INTO paiements_abonnements (
                        abonnement_id, reference_interne, montant_fc, statut
                     ) VALUES (?, ?, ?, 'en_attente')`,
                    [abonnementId, referencePaiement, formule.prixFC]
                );

                // Le commit doit précéder l'appel réseau : le webhook peut arriver
                // très rapidement après la création de la session.
                await connexion.commit();
                connexion.release();
                connexion = null;

            } catch (error) {
                if (connexion) await connexion.rollback();
                console.error("[ABONNEMENTS] Création de la demande impossible :", error.message);
                return res.status(500).json({
                    success: false,
                    message: "Impossible d'enregistrer votre demande de souscription."
                });
            } finally {
                if (connexion) connexion.release();
            }

            // Créer la page de paiement hébergée OPTgateway après le commit SQL.
            try {
                const sessionCheckout = await creerCheckoutAvecRotation({
                    configurationCheckout,
                    formule,
                    abonnementId,
                    referencePublique,
                    referencePaiement,
                    utilisateurId: req.utilisateur.id
                });

                console.log(
                    `[ABONNEMENTS] Session OPTgateway ${sessionCheckout.status} créée pour l'abonnement #${abonnementId}.`
                );

                return res.status(201).json({
                    success: true,
                    message: sessionCheckout.alreadyCompleted
                        ? "Le paiement est déjà déclaré comme terminé par OPTgateway. Vérification de la confirmation CLIC en cours."
                        : "Votre demande est enregistrée. Vous allez être redirigé vers la page sécurisée OPTgateway.",
                    subscription: {
                        id: abonnementId,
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
                        referenceInterne: sessionCheckout.referencePaiement,
                        montantFC: formule.prixFC,
                        statut: "en_attente",
                        fournisseur: "optgateway",
                        sessionId: sessionCheckout.sessionId,
                        checkoutUrl: sessionCheckout.checkoutUrl,
                        sessionStatus: sessionCheckout.status,
                        alreadyCompleted: sessionCheckout.alreadyCompleted,
                        pretPourPaiementEnLigne: true
                    }
                });

            } catch (error) {
                console.error(
                    "[ABONNEMENTS] Création de session OPTgateway impossible :",
                    error.message
                );

                // Ne clôturer la demande que si OPTGateway n'a pas confirmé
                // que la session existe déjà comme terminée.
                await marquerDemandePaiementEchouee(
                    abonnementId,
                    error.referencePaiement || referencePaiement
                );
                if (typeof notifierAbonnement === "function") {
    await notifierAbonnement(abonnementId, { success: false, statut: "echoue" });
    }

                const messageFournisseur = String(
                    error?.response?.data?.error?.message ||
                    error?.response?.data?.message ||
                    error.message ||
                    "Erreur inconnue"
                );

                return res.status(502).json({
                    success: false,
                    code: error.code || "OPTGATEWAY_CHECKOUT_FAILED",
                    retryable: true,
                    message: `OPTgateway n'a pas pu fournir une session payable. Vous pourrez réessayer sans recréer votre compte : ${messageFournisseur}`
                });
            }
        }
    );

    app.post(
        "/api/subscriptions/:id/checkout",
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

            let referencePaiement = null;
            try {
                // TiDB ne prend pas en charge les sous-requêtes scalaires dans
                // une condition JOIN ... ON. Lire d'abord l'abonnement, puis
                // sa dernière tentative dans une requête indépendante.
                const [abonnements] = await pool.execute(
                    `SELECT
                        id,
                        utilisateur_id,
                        reference_publique,
                        formule_code,
                        montant_fc,
                        duree_jours,
                        statut AS abonnement_statut
                     FROM abonnements_utilisateurs
                     WHERE id = ?
                       AND utilisateur_id = ?
                     LIMIT 1`,
                    [id, req.utilisateur.id]
                );

                if (abonnements.length === 0) {
                    return res.status(404).json({
                        success: false,
                        message: "Demande de souscription introuvable."
                    });
                }

                const paiement = abonnements[0];

                // ORDER BY + LIMIT est compatible TiDB et renvoie la tentative
                // la plus récente, sans sous-requête dans une clause ON.
                const [dernieresTentatives] = await pool.execute(
                    `SELECT reference_interne, statut AS paiement_statut
                     FROM paiements_abonnements
                     WHERE abonnement_id = ?
                     ORDER BY id DESC
                     LIMIT 1`,
                    [id]
                );

                const derniereTentative = dernieresTentatives[0] || null;
                paiement.reference_interne = derniereTentative?.reference_interne || null;
                paiement.paiement_statut = derniereTentative?.paiement_statut || null;
                const statutsAbonnementPayables = [
                    "en_attente_paiement",
                    "paiement_echoue",
                    "annule"
                ];

                if (
                    !statutsAbonnementPayables.includes(paiement.abonnement_statut) ||
                    paiement.paiement_statut === "confirme"
                ) {
                    return res.status(409).json({
                        success: false,
                        code: "SOUSCRIPTION_NON_PAYABLE",
                        message: "Cette formule est déjà payée ou n'est plus payable. Actualisez votre abonnement."
                    });
                }

                const formule = FORMULES_ABONNEMENT[paiement.formule_code];
                if (
                    !formule ||
                    Number(paiement.montant_fc) !== Number(formule.prixFC) ||
                    Number(paiement.duree_jours) !== Number(formule.dureeJours)
                ) {
                    return res.status(409).json({
                        success: false,
                        code: "FORMULE_INCOHERENTE",
                        message: "Les données de cette demande ne correspondent plus à une formule CLIC valide. Contactez l'assistance."
                    });
                }

                const configurationCheckout = obtenirConfigurationCheckout(formule);
                if (configurationCheckout.erreur) {
                    return res.status(422).json({
                        success: false,
                        code: configurationCheckout.code || "OPTGATEWAY_NOT_CONFIGURED",
                        retryable: true,
                        message: configurationCheckout.erreur
                    });
                }

                // Après un échec/une annulation, générer une nouvelle référence.
                // Si une tentative est déjà ouverte, la conserver.
                if (
                    !paiement.reference_interne ||
                    paiement.paiement_statut !== "en_attente"
                ) {
                    const nouvelleTentative = await creerNouvelleTentativePaiement({
                        utilisateurId: req.utilisateur.id,
                        abonnementId: Number(paiement.id),
                        montantFC: Number(paiement.montant_fc),
                        referenceAClore: paiement.reference_interne || null
                    });
                    referencePaiement = nouvelleTentative.referencePaiement;
                } else {
                    referencePaiement = paiement.reference_interne;
                }

                const sessionCheckout = await creerCheckoutAvecRotation({
                    configurationCheckout,
                    formule,
                    abonnementId: Number(paiement.id),
                    referencePublique: paiement.reference_publique,
                    referencePaiement,
                    utilisateurId: req.utilisateur.id
                });

                return res.json({
                    success: true,
                    message: sessionCheckout.alreadyCompleted
                        ? "OPTgateway indique que cette session est terminée. CLIC attend la confirmation du webhook avant d'activer la formule."
                        : "Nouvelle session de paiement disponible. Vous allez être redirigé vers OPTgateway.",
                    subscription: {
                        id: Number(paiement.id),
                        reference: paiement.reference_publique,
                        formuleCode: formule.code,
                        formuleNom: formule.nom,
                        montantFC: formule.prixFC,
                        dureeJours: formule.dureeJours,
                        statut: "en_attente_paiement"
                    },
                    payment: {
                        referenceInterne: sessionCheckout.referencePaiement,
                        fournisseur: "optgateway",
                        sessionId: sessionCheckout.sessionId,
                        checkoutUrl: sessionCheckout.checkoutUrl,
                        sessionStatus: sessionCheckout.status,
                        alreadyCompleted: sessionCheckout.alreadyCompleted,
                        statut: "en_attente"
                    }
                });

            } catch (error) {
                const referenceEnEchec = error.referencePaiement || referencePaiement;

                console.error("[ABONNEMENTS] Reprise Checkout impossible :", {
                    abonnementId: id,
                    referencePaiement: referenceEnEchec || null,
                    code: error.code || "UNKNOWN",
                    errno: error.errno || null,
                    sqlState: error.sqlState || null,
                    sqlMessage: error.sqlMessage || null,
                    message: error.message || "Erreur inconnue"
                });

                // Une erreur SQL de lecture ne doit pas marquer arbitrairement
                // le dernier paiement comme échoué. Seule une tentative connue
                // et réellement envoyée au Checkout peut être clôturée ici.
                if (referenceEnEchec) {
                    await marquerDemandePaiementEchouee(id, referenceEnEchec);
                }

                return res.status(502).json({
                    success: false,
                    code: error.code || "OPTGATEWAY_CHECKOUT_RESUME_FAILED",
                    retryable: true,
                    message: error.message || "Impossible de reprendre le paiement OPTgateway. Vous pouvez réessayer."
                });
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
                // Plusieurs événements signés peuvent confirmer la même référence
                // (ex. checkout.session.completed puis payment.succeeded).
                // La référence CLIC et le montant ont déjà été contrôlés : ne pas
                // exiger que les identifiants externes soient identiques.
                await connexion.commit();
                return {
                    success: true,
                    alreadyConfirmed: true,
                    abonnementId: Number(paiement.abonnement_id)
                };
            }

            const statutsPaiementAcceptes = ["en_attente", "echoue", "annule"];
            const statutsAbonnementAcceptes = [
                "en_attente_paiement",
                "paiement_echoue",
                "annule"
            ];

            if (
                !statutsPaiementAcceptes.includes(paiement.paiement_statut) ||
                !statutsAbonnementAcceptes.includes(paiement.abonnement_statut)
            ) {
                throw new Error("Cette demande de souscription ne peut plus être activée dans son état actuel.");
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

              const [activation] = await connexion.execute(
                `UPDATE abonnements_utilisateurs
                 SET statut = 'actif',
                     date_debut = NOW(),
                     date_fin = DATE_ADD(NOW(), INTERVAL duree_jours DAY)
                 WHERE id = ?
                   AND statut IN ('en_attente_paiement', 'paiement_echoue', 'annule')`,
                [paiement.abonnement_id]
            );

            if (activation.affectedRows !== 1) {
                throw new Error("L'abonnement n'a pas pu être activé après confirmation du paiement.");
            }

            // Une seule tentative doit pouvoir activer cette formule.
            // Les autres sessions ouvertes sont clôturées côté CLIC.
            await connexion.execute(
                `UPDATE paiements_abonnements
                 SET statut = 'annule'
                 WHERE abonnement_id = ?
                   AND id <> ?
                   AND statut = 'en_attente'`,
                [paiement.abonnement_id, paiement.paiement_id]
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

    async function terminerDemandePaiementAbonnement({ referenceInterne, statut }) {
        const statutPaiement = String(statut || "").toLowerCase();
        if (!referenceInterne || !["echoue", "annule"].includes(statutPaiement)) {
            throw new Error("Référence ou statut final de paiement invalide.");
        }

        let connexion;
        try {
            connexion = await pool.getConnection();
            await connexion.beginTransaction();

            const [references] = await connexion.execute(
                `SELECT a.utilisateur_id
                 FROM paiements_abonnements p
                 INNER JOIN abonnements_utilisateurs a ON a.id = p.abonnement_id
                 WHERE p.reference_interne = ?
                 LIMIT 1`,
                [String(referenceInterne)]
            );

            if (references.length === 0) {
                await connexion.commit();
                return { found: false, alreadyConfirmed: false };
            }

            await connexion.execute(
                "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
                [references[0].utilisateur_id]
            );

            const [lignes] = await connexion.execute(
                `SELECT
                    p.id AS paiement_id,
                    p.statut AS paiement_statut,
                    a.id AS abonnement_id,
                    a.statut AS abonnement_statut
                 FROM paiements_abonnements p
                 INNER JOIN abonnements_utilisateurs a ON a.id = p.abonnement_id
                 WHERE p.reference_interne = ?
                 LIMIT 1 FOR UPDATE`,
                [String(referenceInterne)]
            );

            if (lignes.length === 0) {
                await connexion.commit();
                return { found: false, alreadyConfirmed: false };
            }

            const ligne = lignes[0];
            if (
                ligne.paiement_statut === "confirme" ||
                ligne.abonnement_statut === "actif"
            ) {
                await connexion.commit();
                return {
                    found: true,
                    alreadyConfirmed: true,
                    abonnementId: Number(ligne.abonnement_id)
                };
            }

            await connexion.execute(
                `UPDATE paiements_abonnements
                 SET fournisseur = 'optgateway', statut = ?
                 WHERE id = ? AND statut IN ('en_attente', 'echoue', 'annule')`,
                [statutPaiement, ligne.paiement_id]
            );

            const [autresTentatives] = await connexion.execute(
                `SELECT id
                 FROM paiements_abonnements
                 WHERE abonnement_id = ?
                   AND statut = 'en_attente'
                 LIMIT 1 FOR UPDATE`,
                [ligne.abonnement_id]
            );

            if (autresTentatives.length > 0) {
                // Un nouvel essai est déjà ouvert : un ancien webhook négatif
                // ne doit pas fermer la formule ni bloquer le bouton de reprise.
                await connexion.execute(
                    `UPDATE abonnements_utilisateurs
                     SET statut = 'en_attente_paiement'
                     WHERE id = ?
                       AND statut IN ('en_attente_paiement', 'paiement_echoue', 'annule')`,
                    [ligne.abonnement_id]
                );
            } else {
                const statutAbonnement = statutPaiement === "annule"
                    ? "annule"
                    : "paiement_echoue";

                await connexion.execute(
                    `UPDATE abonnements_utilisateurs
                     SET statut = ?
                     WHERE id = ?
                       AND statut IN ('en_attente_paiement', 'paiement_echoue', 'annule')`,
                    [statutAbonnement, ligne.abonnement_id]
                );
            }

            await connexion.commit();
            return {
                found: true,
                alreadyConfirmed: false,
                abonnementId: Number(ligne.abonnement_id),
                retryable: true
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
        confirmerPaiementAbonnement,
        terminerDemandePaiementAbonnement
    };
}

module.exports = creerModuleAbonnements;
