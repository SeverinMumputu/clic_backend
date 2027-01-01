const express = require("express");
const cors = require("cors");
const mysql = require("mysql2");
const crypto = require("crypto");
const { OAuth2Client } = require("google-auth-library");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

// =====================================================
// CONFIGURATION CORS — FRONTEND CLIC
// =====================================================
const ORIGINES_AUTORISEES = new Set(
    (process.env.FRONTEND_ORIGINS || "http://localhost:1122")
        .split(",")
        .map(valeur => valeur.trim())
        .filter(Boolean)
);

const corsOptions = {
    origin: (origine, callback) => {

        // Autoriser les requêtes sans origine
        // (ex. : certains appels serveur à serveur).
        if (!origine) {
            return callback(null, true);
        }

        if (ORIGINES_AUTORISEES.has(origine)) {
            return callback(null, true);
        }

        console.warn(`[CORS] Origine refusée : ${origine}`);

        return callback(
            new Error(`Origine non autorisée : ${origine}`)
        );
    },

    credentials: true,

    methods: [
        "GET",
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
        "OPTIONS"
    ],

    allowedHeaders: [
        "Content-Type",
        "Authorization"
    ],

    optionsSuccessStatus: 204
};

// CORS doit être activé avant les routes API.
app.use(cors(corsOptions));

// OPTGateway doit recevoir le corps HTTP BRUT pour vérifier la signature.
// Les autres routes continuent de recevoir req.body au format JSON.
const parserCorpsJSON = express.json({ limit: "20kb" });
const parserCorpsWebhook = express.raw({
    type: ["application/json", "application/*+json"],
    limit: "100kb"
});

app.use((req, res, next) => {
    const chemin = String(req.path || "/").replace(/\/+$/, "") || "/";
    const parser = chemin === "/webhooks/optgateway"
        ? parserCorpsWebhook
        : parserCorpsJSON;

    return parser(req, res, next);
});

/*
const pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "clic",
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    charset: "utf8mb4"
});*/



// =====================================================
// CONFIGURATION MYSQL — LOCAL ET PRODUCTION
// =====================================================

const EST_VERCEL = process.env.VERCEL === "1";

const EST_PRODUCTION =
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production";

// Hôte de la base de données
const DB_HOST = String(
    process.env.DB_HOST ||
    (EST_PRODUCTION ? "" : "127.0.0.1")
).trim();

// Port MySQL / TiDB
const DB_PORT = Number(
    process.env.DB_PORT || (EST_PRODUCTION ? 4000 : 3306)
);

// Activation TLS
const DB_SSL = String(
    process.env.DB_SSL || "false"
).toLowerCase() === "true";

// Nombre maximal de connexions par instance
const DB_CONNECTION_LIMIT = Number(
    process.env.DB_CONNECTION_LIMIT ||
    (EST_VERCEL ? 3 : 10)
);

// OPTGateway attend une réponse HTTP 2xx en moins de 10 secondes.
// Sur Vercel, limiter le handshake MySQL pour éviter que la fonction
// n'expire avant de pouvoir retourner une réponse exploitable.
const DB_CONNECT_TIMEOUT_MS = Number(
    process.env.DB_CONNECT_TIMEOUT_MS || (EST_VERCEL ? 4500 : 10000)
);

// Vérification de la configuration
if (EST_PRODUCTION) {

    const variablesObligatoires = [
        "DB_HOST",
        "DB_USER",
        "DB_PASSWORD",
        "DB_NAME"
    ];

    const variablesManquantes = variablesObligatoires.filter(
        nom => !String(process.env[nom] || "").trim()
    );

    if (variablesManquantes.length > 0) {
        throw new Error(
            `[MYSQL] Variables manquantes : ${variablesManquantes.join(", ")}`
        );
    }

    if (
        ["localhost", "127.0.0.1", "::1"].includes(DB_HOST.toLowerCase())
    ) {
        throw new Error(
            "[MYSQL] Une base distante est obligatoire en production."
        );
    }

    if (!DB_SSL) {
        throw new Error(
            "[MYSQL] La connexion TLS doit être activée en production."
        );
    }
}

if (!Number.isInteger(DB_PORT) || DB_PORT <= 0 || DB_PORT > 65535) {
    throw new Error("[MYSQL] Port invalide.");
}

if (!Number.isInteger(DB_CONNECTION_LIMIT) || DB_CONNECTION_LIMIT < 1) {
    throw new Error("[MYSQL] DB_CONNECTION_LIMIT invalide.");
}

if (!Number.isInteger(DB_CONNECT_TIMEOUT_MS) || DB_CONNECT_TIMEOUT_MS < 1000) {
    throw new Error("[MYSQL] DB_CONNECT_TIMEOUT_MS invalide (minimum 1000 ms).");
}

// Fermeture des connexions inactives
const DB_MAX_IDLE = Math.min(
    EST_VERCEL ? 1 : 5,
    DB_CONNECTION_LIMIT - 1
);

// =====================================================
// CRÉATION DU POOL MYSQL NATIF
// =====================================================

const mysqlPool = mysql.createPool({

    host: DB_HOST,
    port: DB_PORT,

    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "",
    database: process.env.DB_NAME || "clic",

    // TLS pour TiDB Cloud
    ssl: DB_SSL
        ? {
            minVersion: "TLSv1.2",
            rejectUnauthorized: true
        }
        : undefined,

    waitForConnections: true,

    connectionLimit: DB_CONNECTION_LIMIT,
    maxIdle: DB_MAX_IDLE,
    idleTimeout: 10000,

    queueLimit: 0,

    connectTimeout: DB_CONNECT_TIMEOUT_MS,

    enableKeepAlive: true,
    keepAliveInitialDelay: 0,

    charset: "utf8mb4"
});

// =====================================================
// GESTION DU POOL SUR VERCEL
// =====================================================

// IMPORTANT : transmettre le pool natif à Vercel,
// et non le PromisePool.

let attendreApresReponseVercel = null;

if (EST_VERCEL) {

    const { attachDatabasePool, waitUntil } = require("@vercel/functions");

    attachDatabasePool(mysqlPool);
    attendreApresReponseVercel = waitUntil;

    console.log("[VERCEL] Pool MySQL natif attaché ; waitUntil disponible.");
}

// =====================================================
// INTERFACE PROMISE POUR LE RESTE DU SERVEUR
// =====================================================

// Toutes les routes existantes continuent d'utiliser
// pool.execute(), pool.query() et pool.getConnection().

const pool = mysqlPool.promise();

// Informations de configuration
console.log(
    `[MYSQL] Environnement : ${
        EST_PRODUCTION ? "PRODUCTION" : "DEVELOPPEMENT"
    }`
);

console.log(
    `[MYSQL] Serveur : ${EST_PRODUCTION ? "BASE DISTANTE" : DB_HOST}`
);

console.log(
    `[MYSQL] Pool : ${DB_CONNECTION_LIMIT} connexions maximum, ${DB_MAX_IDLE} inactives maximum.`
);


// =====================================================
// OPTGATEWAY — INITIALISATION DU SDK
// =====================================================

let OPTGatewaySDK = null;
let optgateway = null;

async function initialiserOptGateway() {
    const cleAPI = String(process.env.OPTGATEWAY_KEY || "").trim();

    console.log(
        `[OPTGATEWAY CONFIG] clé API présente : ${Boolean(cleAPI)} ; ` +
        `secret webhook présent : ${Boolean(String(process.env.OPTGATEWAY_WEBHOOK_SECRET || "").trim())}.`
    );

    // La clé API sert aux paiements sortants (création de session).
    // La réception des webhooks utilise séparément OPTGATEWAY_WEBHOOK_SECRET
    // et une vérification HMAC native : elle ne dépend pas du SDK.
    if (!cleAPI) {
        OPTGatewaySDK = null;
        optgateway = null;
        console.warn(
            "[OPTGATEWAY] SDK sortant non initialisé : OPTGATEWAY_KEY est absent. " +
            "La réception des webhooks reste possible si OPTGATEWAY_WEBHOOK_SECRET est configuré."
        );
        return false;
    }

    try {
        const sdk = await import("@enywork/optgateway");
        OPTGatewaySDK = sdk.default;

        if (typeof OPTGatewaySDK !== "function") {
            throw new Error("Export du constructeur OPTgateway introuvable.");
        }

        optgateway = new OPTGatewaySDK(cleAPI, {
            baseUrl: "https://pay.optgateway.com"
        });

        console.log("[OPTGATEWAY] SDK sortant initialisé.");
        return true;
    } catch (error) {
        OPTGatewaySDK = null;
        optgateway = null;
        console.error(
            "[OPTGATEWAY] Initialisation du SDK sortant impossible :",
            error.message
        );
        // Un échec de chargement du SDK ne doit pas bloquer la réception
        // indépendante des webhooks signés.
        return false;
    }
}

// =====================================================
// AUTHENTIFICATION GOOGLE ET SESSIONS CLIC
// =====================================================

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const NOM_COOKIE_SESSION = "clic_session";
const NOM_COOKIE_NONCE = "clic_google_nonce";
const DUREE_SESSION_MS = 30 * 24 * 60 * 60 * 1000; // 30 jours

function lireCookie(req, nomRecherche) {
    const entete = req.headers.cookie || "";

    for (const element of entete.split(";")) {
        const separateur = element.indexOf("=");
        if (separateur < 0) continue;

        const nom = element.slice(0, separateur).trim();
        if (nom !== nomRecherche) continue;

        const valeur = element.slice(separateur + 1).trim();
        try {
            return decodeURIComponent(valeur);
        } catch (_) {
            return valeur;
        }
    }

    return null;
}

function optionsCookie(dureeMs) {
    const sameSite = String(process.env.COOKIE_SAME_SITE || "Lax").toLowerCase();
    const secureForce = process.env.COOKIE_SECURE;
    const secure = secureForce === "true" ||
        (secureForce !== "false" && process.env.NODE_ENV === "production") ||
        sameSite === "none";

    const options = {
        httpOnly: true,
        secure,
        sameSite,
        path: "/"
    };

    if (typeof dureeMs === "number") options.maxAge = dureeMs;
    return options;
}

function effacerCookie(res, nom) {
    const options = optionsCookie();
    delete options.maxAge;
    res.clearCookie(nom, options);
}

function verifierOrigineNavigateur(req, res, next) {
    const origine = req.get("Origin");

    if (origine && !ORIGINES_AUTORISEES.has(origine)) {
        return res.status(403).json({
            success: false,
            message: "Origine non autorisée. Vérifiez FRONTEND_ORIGINS dans le fichier .env."
        });
    }

    next();
}

function empreinteJeton(jeton) {
    return crypto.createHash("sha256").update(jeton).digest("hex");
}

async function exigerAuthentification(req, res, next) {
    try {
        const jeton = lireCookie(req, NOM_COOKIE_SESSION);

        if (!jeton) {
            return res.status(401).json({
                success: false,
                message: "Vous devez vous connecter pour accéder à cette ressource."
            });
        }

        const empreinte = empreinteJeton(jeton);
        const [lignes] = await pool.execute(
            `SELECT
                s.id AS session_id,
                u.id,
                u.prenom,
                u.nom,
                u.nom_affiche,
                u.adresse_email,
                u.date_verification_email,
                u.telephone,
                u.date_verification_telephone,
                u.url_photo_profil,
                u.statut
             FROM sessions_utilisateurs s
             INNER JOIN utilisateurs u ON u.id = s.utilisateur_id
             WHERE s.empreinte_jeton = ?
               AND s.date_revocation IS NULL
               AND s.date_expiration > NOW()
             LIMIT 1`,
            [empreinte]
        );

        if (lignes.length === 0 || lignes[0].statut !== "actif") {
            effacerCookie(res, NOM_COOKIE_SESSION);
            return res.status(401).json({
                success: false,
                message: "Votre session a expiré. Veuillez vous reconnecter."
            });
        }

        req.utilisateur = lignes[0];
        req.sessionId = lignes[0].session_id;
        next();

    } catch (error) {
        console.error("[AUTH] Vérification de session impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de vérifier votre session."
        });
    }
}

function presenterUtilisateur(utilisateur) {
    const nomComplet = utilisateur.nom_affiche ||
        [utilisateur.prenom, utilisateur.nom].filter(Boolean).join(" ") ||
        utilisateur.adresse_email;

    return {
        id: Number(utilisateur.id),
        name: nomComplet,
        firstName: utilisateur.prenom || "",
        lastName: utilisateur.nom || "",
        email: utilisateur.adresse_email,
        emailVerified: Boolean(utilisateur.date_verification_email),
        phone: utilisateur.telephone || "",
        phoneVerified: Boolean(utilisateur.date_verification_telephone),
        picture: utilisateur.url_photo_profil || ""
    };
}

// =====================================================
// FILE DURABLE DES WEBHOOKS OPTGATEWAY
// En production, exécuter une fois le fichier migration_optgateway_webhooks.sql.
// En développement local, cette table est créée automatiquement.
// =====================================================

async function initialiserTableWebhookOptgateway() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS optgateway_webhook_events (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            event_id VARCHAR(190) NOT NULL,
            event_type VARCHAR(100) NOT NULL DEFAULT '',
            reference_interne VARCHAR(190) NULL,
            payload_json LONGTEXT NOT NULL,
            statut ENUM('recu', 'traitement', 'traite', 'ignore', 'erreur')
                NOT NULL DEFAULT 'recu',
            tentatives SMALLINT UNSIGNED NOT NULL DEFAULT 0,
            derniere_erreur TEXT NULL,
            date_reception DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                ON UPDATE CURRENT_TIMESTAMP,
            date_traitement DATETIME NULL,
            PRIMARY KEY (id),
            UNIQUE KEY uq_optgateway_webhook_event_id (event_id),
            KEY idx_optgateway_webhook_statut_date (statut, date_mise_a_jour),
            KEY idx_optgateway_webhook_reference (reference_interne, date_reception)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    // Mise à niveau des bases locales qui possèdent déjà l'ancienne table.
    const [colonnes] = await pool.execute(
        `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'optgateway_webhook_events'
           AND COLUMN_NAME = 'reference_interne'`
    );

    if (colonnes.length === 0) {
        await pool.query(
            `ALTER TABLE optgateway_webhook_events
             ADD COLUMN reference_interne VARCHAR(190) NULL AFTER event_type`
        );
    }

    const [index] = await pool.execute(
        `SELECT INDEX_NAME
         FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'optgateway_webhook_events'
           AND INDEX_NAME = 'idx_optgateway_webhook_reference'`
    );

    if (index.length === 0) {
        await pool.query(
            `CREATE INDEX idx_optgateway_webhook_reference
             ON optgateway_webhook_events (reference_interne, date_reception)`
        );
    }

}

//table des paiement de commande
async function initialiserTablePaiementsCommandes() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS paiements_commandes (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            commande_id BIGINT UNSIGNED NOT NULL,
            reference_interne CHAR(36) NOT NULL,
            fournisseur VARCHAR(50) NULL,
            reference_fournisseur VARCHAR(190) NULL,
            montant_fc BIGINT UNSIGNED NOT NULL,
            statut ENUM('en_attente', 'confirme', 'echoue', 'annule')
                NOT NULL DEFAULT 'en_attente',
            session_id VARCHAR(190) NULL,
            date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            date_confirmation DATETIME NULL,
            date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_paiements_commandes_commande (commande_id),
            UNIQUE KEY uq_paiements_commandes_reference (reference_interne),
            UNIQUE KEY uq_paiements_commandes_fournisseur (fournisseur, reference_fournisseur),
            KEY idx_paiements_commandes_statut (statut, date_creation),
            CONSTRAINT fk_paiements_commandes_commande
                FOREIGN KEY (commande_id)
                REFERENCES commandes (id)
                ON UPDATE CASCADE
                ON DELETE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
}

// =====================================================
// INITIALISATION UNIQUE DE L'APPLICATION
// =====================================================
// Sur Vercel, l'initialisation SQL est exécutée pendant la première
// requête de l'instance, et non pendant le chargement du module.
// Cela évite les libérations de connexions hors du contexte requête.

let initialisationPromise = null;

async function initialiserApplication() {
    if (!initialisationPromise) {
        initialisationPromise = (async () => {
            await pool.query("SELECT 1");
            console.log("[MYSQL] Connexion à la base clic réussie.");

            // En développement local, on conserve la création/mise à jour
            // automatique des tables et du catalogue.
            // En production, le schéma a déjà été migré : ne pas lancer des
            // CREATE/ALTER/INSERT à chaque nouvelle instance serverless.
            if (!EST_PRODUCTION) {
                await initialiserTablePreferences();
                await abonnementService.initialiserTables();
                await initialiserCatalogue();
                await initialiserTableWebhookOptgateway();
                await initialiserTablePaiementsCommandes();
                await notificationService.initialiserTables();
            } else {
                console.log(
                    "[MYSQL] Schéma de production déjà préparé : migrations ignorées au démarrage."
                );
            }

            await initialiserOptGateway();

            console.log("[CLIC] Initialisation de l'application terminée.");
        })().catch(error => {
            // Autoriser une nouvelle tentative si la base est temporairement
            // indisponible pendant le premier appel.
            initialisationPromise = null;
            throw error;
        });
    }

    return initialisationPromise;
}

// Ce middleware doit rester AVANT toutes les routes API.
app.use((req, res, next) => {
    // Un test de webhook signé doit pouvoir être acquitté sans initialiser
    // toute la base. Les événements de paiement confirmé initialiseront SQL
    // juste avant d'appeler le service d'abonnement.
    if (req.path === "/webhooks/optgateway") {
        return next();
    }

    initialiserApplication()
        .then(() => next())
        .catch(error => {
            console.error(
                "[INITIALISATION] Service temporairement indisponible :",
                error.message
            );

            if (!res.headersSent) {
                return res.status(503).json({
                    success: false,
                    service: "CLIC Backend API",
                    message: "Le service CLIC est temporairement indisponible. Réessayez dans quelques instants."
                });
            }
        });
});

// =====================================================
// MODULE ABONNEMENTS — ROUTES APRÈS INITIALISATION
// =====================================================

const creerModuleNotifications = require("./notifications-backend");

const notificationService = creerModuleNotifications({
    app,
    pool,
    exigerAuthentification,
    verifierOrigineNavigateur
});

const creerModuleAbonnements = require("./abonnements");
const abonnementService = creerModuleAbonnements({
    app,
    pool,
    exigerAuthentification,
    verifierOrigineNavigateur,
    getOptgateway: () => optgateway,
    notifierAbonnement: (...args) => notificationService.notifierAbonnement(...args)
});

// =====================================================
// WEBHOOK OPTGATEWAY — NOTIFICATIONS DE PAIEMENT
// URL publique : https://backend-clic.vercel.app/webhooks/optgateway
// Méthode : POST. Cette route est publique, mais chaque notification
// doit posséder une signature OPTGateway valide.
// =====================================================

// Vérification HMAC conforme à la documentation OPTgateway.
// En-tête attendu : t=HORODATAGE,v1=SIGNATURE_HEX.
function verifierSignatureOptGateway(corpsBrut, enteteSignature, secret) {
    if (!Buffer.isBuffer(corpsBrut) || !secret || !enteteSignature) {
        return false;
    }

    const parties = {};
    for (const element of String(enteteSignature).split(",")) {
        const separateur = element.indexOf("=");
        if (separateur <= 0) continue;

        const cle = element.slice(0, separateur).trim();
        const valeur = element.slice(separateur + 1).trim();
        if (cle && valeur) parties[cle] = valeur;
    }

    const horodatage = parties.t;
    const signatureHex = parties.v1;

    if (
        !/^\d+$/.test(String(horodatage || "")) ||
        !/^[a-f0-9]{64}$/i.test(String(signatureHex || ""))
    ) {
        return false;
    }

    const horodatageNombre = Number(horodatage);
    if (
        !Number.isSafeInteger(horodatageNombre) ||
        Math.abs(Math.floor(Date.now() / 1000) - horodatageNombre) > 300
    ) {
        return false;
    }

    const signatureAttendue = crypto
        .createHmac("sha256", secret)
        .update(`${horodatage}.`)
        .update(corpsBrut)
        .digest();

    const signatureRecue = Buffer.from(signatureHex, "hex");

    return signatureRecue.length === signatureAttendue.length &&
        crypto.timingSafeEqual(signatureRecue, signatureAttendue);
}

// =====================================================
// ENREGISTREMENT DURABLE DU WEBHOOK
// Une seule requête SQL : évite le SELECT supplémentaire avant le HTTP 200.
// La table optgateway_webhook_events existe déjà en production.
// =====================================================

const ERREURS_MYSQL_TRANSITOIRES_WEBHOOK = new Set([
    "PROTOCOL_CONNECTION_LOST",
    "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR",
    "ECONNRESET",
    "ECONNREFUSED",
    "EPIPE",
    "ER_LOCK_DEADLOCK"
]);

function journaliserErreurWebhook(etape, error, tentative = 1) {
    console.error("[OPTGATEWAY WEBHOOK]", JSON.stringify({
        etape,
        tentative,
        code: error && error.code ? String(error.code) : "UNKNOWN",
        errno: error && error.errno ? error.errno : null,
        sqlState: error && error.sqlState ? String(error.sqlState) : null,
        message: error && error.message ? String(error.message).slice(0, 1000) : "Erreur inconnue"
    }));
}

async function enregistrerWebhookDurable(
    eventId,
    typeEvenement,
    payloadJson,
    referenceInterne
) {
    let connexion;

    try {
        connexion = await pool.getConnection();

        const [resultat] = await connexion.execute(
            `INSERT INTO optgateway_webhook_events (
                event_id, event_type, reference_interne, payload_json, statut
             ) VALUES (?, ?, ?, ?, 'recu')
             ON DUPLICATE KEY UPDATE
                id = LAST_INSERT_ID(id),
                reference_interne = COALESCE(reference_interne, VALUES(reference_interne))`,
            [
                eventId,
                String(typeEvenement || '').slice(0, 100),
                referenceInterne || null,
                payloadJson
            ]
        );

        // Le résultat de mysql2 est stocké dans « resultat ».
        // Il faut conserver exactement ce nom dans les lectures suivantes.
        const id = String(resultat.insertId || '');

        if (!/^\d+$/.test(id) || id === '0') {
            throw new Error("MySQL n'a pas retourné l'identifiant de l'événement webhook.");
        }

        return {
            id,
            // INSERT = 1 ligne ; ON DUPLICATE KEY UPDATE = 0 ou 2 lignes
            // selon que la mise à jour modifie effectivement une valeur.
            duplicate: Number(resultat.affectedRows) !== 1
        };
    } finally {
        if (connexion) connexion.release();
    }
}



async function confirmerPaiementCommande({
    referenceInterne,
    referenceFournisseur,
    fournisseur,
    montantFC
}) {
    if (!referenceInterne || !referenceFournisseur || !fournisseur) {
        throw new Error("Références de paiement de commande incomplètes.");
    }

    let connexion;
    try {
        connexion = await pool.getConnection();
        await connexion.beginTransaction();

        const [references] = await connexion.execute(
            `SELECT c.utilisateur_id
             FROM paiements_commandes p
             INNER JOIN commandes c ON c.id = p.commande_id
             WHERE p.reference_interne = ?
             LIMIT 1`,
            [String(referenceInterne)]
        );

        if (references.length === 0) {
            throw new Error("Référence de paiement de commande CLIC introuvable.");
        }

        // Même ordre de verrouillage que POST /api/orders.
        await connexion.execute(
            "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
            [references[0].utilisateur_id]
        );

        const [lignes] = await connexion.execute(
            `SELECT
                p.id AS paiement_id,
                p.commande_id,
                p.montant_fc,
                p.fournisseur,
                p.reference_fournisseur,
                p.statut AS paiement_statut,
                c.statut AS commande_statut
             FROM paiements_commandes p
             INNER JOIN commandes c ON c.id = p.commande_id
             WHERE p.reference_interne = ?
             LIMIT 1
             FOR UPDATE`,
            [String(referenceInterne)]
        );

        const paiement = lignes[0];

        if (Number(montantFC) !== Number(paiement.montant_fc)) {
            throw new Error("Le montant confirmé par OPTgateway ne correspond pas au montant attendu par CLIC.");
        }

        if (paiement.paiement_statut === "confirme") {
            if (
                String(paiement.fournisseur || "") !== String(fournisseur).slice(0, 50) ||
                String(paiement.reference_fournisseur || "") !== String(referenceFournisseur).slice(0, 190)
            ) {
                throw new Error("Cette référence CLIC a déjà été confirmée avec une autre référence fournisseur.");
            }

            await connexion.commit();
            return {
                success: true,
                alreadyConfirmed: true,
                commandeId: Number(paiement.commande_id)
            };
        }

        if (
            paiement.paiement_statut !== "en_attente" ||
            paiement.commande_statut !== "en_attente"
        ) {
            throw new Error("Cette commande n'est plus dans un état permettant une confirmation de paiement.");
        }

        await connexion.execute(
            `UPDATE paiements_commandes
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

        // C'est seulement ici que la commande devient visible pour Thor.
        await connexion.execute(
            `INSERT INTO taches_thor (commande_id, statut)
             VALUES (?, 'en_attente')`,
            [paiement.commande_id]
        );

        await connexion.execute(
            `INSERT INTO evenements_commandes (
                commande_id, acteur, ancien_statut, nouveau_statut, message
             ) VALUES (?, 'api', 'en_attente', 'en_attente', ?)`,
            [
                paiement.commande_id,
                "Paiement OPTgateway confirmé par webhook signé. Commande débloquée et tâche créée pour Thor."
            ]
        );

        await connexion.commit();
        return {
            success: true,
            alreadyConfirmed: false,
            commandeId: Number(paiement.commande_id)
        };

    } catch (error) {
        if (connexion) await connexion.rollback();
        throw error;
    } finally {
        if (connexion) connexion.release();
    }
}

async function terminerPaiementCommande({ referenceInterne, statut, message }) {
    if (!referenceInterne || !["echoue", "annule"].includes(statut)) {
        throw new Error("Données de clôture du paiement de commande invalides.");
    }

    let connexion;
    try {
        connexion = await pool.getConnection();
        await connexion.beginTransaction();

        const [references] = await connexion.execute(
            `SELECT c.utilisateur_id
             FROM paiements_commandes p
             INNER JOIN commandes c ON c.id = p.commande_id
             WHERE p.reference_interne = ?
             LIMIT 1`,
            [String(referenceInterne)]
        );

        if (references.length === 0) {
            await connexion.rollback();
            return { found: false };
        }

        await connexion.execute(
            "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
            [references[0].utilisateur_id]
        );

        const [lignes] = await connexion.execute(
            `SELECT
                p.id AS paiement_id,
                p.commande_id,
                p.statut AS paiement_statut,
                c.statut AS commande_statut
             FROM paiements_commandes p
             INNER JOIN commandes c ON c.id = p.commande_id
             WHERE p.reference_interne = ?
             LIMIT 1
             FOR UPDATE`,
            [String(referenceInterne)]
        );

        const paiement = lignes[0];

        // Un événement d'échec tardif ne peut jamais annuler un paiement confirmé.
        if (paiement.paiement_statut !== "en_attente") {
            await connexion.commit();
            return { found: true, alreadyFinal: true, commandeId: Number(paiement.commande_id) };
        }

        if (paiement.commande_statut !== "en_attente") {
            await connexion.commit();
            return { found: true, alreadyFinal: true, commandeId: Number(paiement.commande_id) };
        }

        const messageFinal = String(message || "Paiement OPTgateway non abouti.").slice(0, 5000);

        await connexion.execute(
            `UPDATE paiements_commandes
             SET statut = ?
             WHERE id = ? AND statut = 'en_attente'`,
            [statut, paiement.paiement_id]
        );

        await connexion.execute(
            `UPDATE commandes
             SET statut = 'echouee',
                 message_resultat = ?,
                 date_completion = NOW()
             WHERE id = ? AND statut = 'en_attente'`,
            [messageFinal, paiement.commande_id]
        );

        await connexion.execute(
            `INSERT INTO evenements_commandes (
                commande_id, acteur, ancien_statut, nouveau_statut, message
             ) VALUES (?, 'api', 'en_attente', 'echouee', ?)`,
            [paiement.commande_id, messageFinal]
        );

        await connexion.commit();
        return { found: true, alreadyFinal: false, commandeId: Number(paiement.commande_id) };

    } catch (error) {
        if (connexion) await connexion.rollback();
        throw error;
    } finally {
        if (connexion) connexion.release();
    }
}



// =====================================================
// TRAITEMENT ASYNCHRONE ET IDEMPOTENT DES WEBHOOKS
// =====================================================

async function traiterWebhookOptGateway(webhookRowId) {
    const [lignes] = await pool.execute(
        `SELECT id, event_id, event_type, payload_json, statut
         FROM optgateway_webhook_events
         WHERE id = ?
         LIMIT 1`,
        [webhookRowId]
    );

    if (lignes.length === 0) {
        console.warn(`[OPTGATEWAY WEBHOOK] Événement #${webhookRowId} introuvable dans la file.`);
        return;
    }

    const [prise] = await pool.execute(
        `UPDATE optgateway_webhook_events
         SET statut = 'traitement',
             tentatives = tentatives + 1,
             derniere_erreur = NULL
         WHERE id = ?
           AND (
                statut IN ('recu', 'erreur')
                OR (
                    statut = 'traitement'
                    AND date_mise_a_jour < DATE_SUB(NOW(), INTERVAL 3 MINUTE)
                )
           )`,
        [webhookRowId]
    );

    if (prise.affectedRows === 0) return;

    try {
        const evenement = JSON.parse(lignes[0].payload_json);
        const typeEvenement = String(evenement.type || "");
        const donnees = evenement.data && typeof evenement.data === "object"
            ? evenement.data
            : {};

        const evenementsPositifs = new Set([
            "checkout.session.completed",
            "payment.succeeded"
        ]);

        const evenementsAnnules = new Set([
            "payment.cancelled",
            "checkout.session.cancelled"
        ]);

        const evenementsEchoues = new Set([
            "payment.failed",
            "payment.expired",
            "checkout.session.expired"
        ]);

        

        if (evenementsPositifs.has(typeEvenement)) {
    const referenceInterne = String(donnees.reference || "").trim();
    const referenceFournisseur = String(
        donnees.payment_id ||
        (donnees.payment && donnees.payment.id) ||
        donnees.id ||
        evenement.id ||
        lignes[0].event_id
    ).trim();
    const devise = String(donnees.currency || "").trim().toUpperCase();
    const montantFC = Number(donnees.amount);

    if (
        !referenceInterne ||
        !referenceFournisseur ||
        devise !== "CDF" ||
        !Number.isSafeInteger(montantFC) ||
        montantFC <= 0
    ) {
        throw new Error(
            `Données de paiement positives incomplètes ou invalides : référence=${Boolean(referenceInterne)}, devise=${devise || "absente"}, montant=${String(donnees.amount)}`
        );
    }

    const [paiementsCommandes] = await pool.execute(
        `SELECT id
         FROM paiements_commandes
         WHERE reference_interne = ?
         LIMIT 1`,
        [referenceInterne]
    );

    let resultat;
    let resumeConfirmation;

    if (paiementsCommandes.length > 0) {
        resultat = await confirmerPaiementCommande({
            referenceInterne,
            referenceFournisseur,
            fournisseur: "optgateway",
            montantFC
        });
    
        await notificationService.notifierCommande(resultat.commandeId, { success: true });

        resumeConfirmation =
            `Commande #${resultat.commandeId} confirmée` +
            `${resultat.alreadyConfirmed ? " (événement positif répété)" : " ; tâche créée pour Thor"}.`;
    } else {
        // Conserver le parcours des abonnements déjà intégré.
        resultat = await abonnementService.confirmerPaiementAbonnement({
            referenceInterne,
            referenceFournisseur,
            fournisseur: "optgateway",
            montantFC
        });

        await notificationService.notifierAbonnement(resultat.abonnementId, { success: true });

        resumeConfirmation =
            `Abonnement #${resultat.abonnementId} confirmé` +
            `${resultat.alreadyConfirmed ? " (événement positif répété)" : ""}.`;
    }

    await pool.execute(
        `UPDATE optgateway_webhook_events
         SET statut = 'traite', date_traitement = NOW(), derniere_erreur = NULL
         WHERE id = ?`,
        [webhookRowId]
    );

    console.log(`[OPTGATEWAY WEBHOOK] ${resumeConfirmation} Événement : ${typeEvenement}.`);
    return;
}

        if (evenementsAnnules.has(typeEvenement) || evenementsEchoues.has(typeEvenement)) {
    const referenceInterne = String(donnees.reference || "").trim();

    if (!referenceInterne) {
        throw new Error(`Référence CLIC absente de l'événement ${typeEvenement}.`);
    }

    const statutFinal = evenementsAnnules.has(typeEvenement)
        ? "annule"
        : "echoue";

    const [paiementsCommandes] = await pool.execute(
        `SELECT id
         FROM paiements_commandes
         WHERE reference_interne = ?
         LIMIT 1`,
        [referenceInterne]
    );

    let resultat;
    let libellePaiement;

    if (paiementsCommandes.length > 0) {
        resultat = await terminerPaiementCommande({
            referenceInterne,
            statut: statutFinal,
            message: `Paiement OPTgateway non abouti : ${typeEvenement}.`
        });
        libellePaiement = `commande #${resultat.commandeId}`;
    }
     else {
        // Préserver la clôture des demandes d'abonnement déjà intégrées.
        resultat = await abonnementService.terminerDemandePaiementAbonnement({
            referenceInterne,
            statut: statutFinal
        });
        libellePaiement = `abonnement #${resultat.abonnementId}`;
    }

    if (paiementsCommandes.length > 0) {
    await notificationService.notifierCommande(resultat.commandeId, {
        success: false,
        statut: statutFinal
    });
} else if (resultat.abonnementId) {
    await notificationService.notifierAbonnement(resultat.abonnementId, {
        success: false,
        statut: statutFinal
    });
}

    await pool.execute(
        `UPDATE optgateway_webhook_events
         SET statut = ?, date_traitement = NOW(), derniere_erreur = NULL
         WHERE id = ?`,
        [resultat.found ? "traite" : "ignore", webhookRowId]
    );

    console.log(
        `[OPTGATEWAY WEBHOOK] ${typeEvenement} : ` +
        (resultat.found
            ? `${libellePaiement} reconnu` +
              `${resultat.alreadyFinal ? " ; état final déjà fixé, aucune modification." : ` clôturé (${statutFinal}).`}`
            : "aucun paiement CLIC correspondant.")
    );
    return;
}

        if (typeEvenement === "payment.review_required") {
            // OPTGateway examine encore le paiement : ne pas activer et ne pas
            // marquer la demande comme échouée. Le client reste en attente.
            await pool.execute(
                `UPDATE optgateway_webhook_events
                 SET statut = 'ignore', date_traitement = NOW(), derniere_erreur = ?
                 WHERE id = ?`,
                ["Paiement en vérification par OPTgateway ; abonnement laissé en attente.", webhookRowId]
            );
            console.warn(
                `[OPTGATEWAY WEBHOOK] Paiement en vérification : événement ${lignes[0].event_id}.`
            );
            return;
        }

        await pool.execute(
            `UPDATE optgateway_webhook_events
             SET statut = 'ignore', date_traitement = NOW(), derniere_erreur = NULL
             WHERE id = ?`,
            [webhookRowId]
        );
        console.log(
            `[OPTGATEWAY WEBHOOK] Événement ${lignes[0].event_id} ignoré : ${typeEvenement || "type inconnu"}.`
        );

    } catch (error) {
        try {
            await pool.execute(
                `UPDATE optgateway_webhook_events
                 SET statut = 'erreur', derniere_erreur = ?, date_traitement = NULL
                 WHERE id = ?`,
                [String(error.message || "Erreur inconnue").slice(0, 4000), webhookRowId]
            );
        } catch (erreurJournalisation) {
            console.error(
                `[OPTGATEWAY WEBHOOK] Impossible de journaliser l'échec de l'événement #${webhookRowId} :`,
                erreurJournalisation.message
            );
        }
        throw error;
    }
}

async function traiterWebhookOptGatewayAvecRelances(webhookRowId) {
    const nombreTentatives = 3;

    for (let tentative = 1; tentative <= nombreTentatives; tentative++) {
        try {
            await traiterWebhookOptGateway(webhookRowId);
            return;
        } catch (error) {
            console.error(
                `[OPTGATEWAY WEBHOOK] Échec du traitement #${webhookRowId} ` +
                `(tentative ${tentative}/${nombreTentatives}) : ${error.message}`
            );

            if (tentative < nombreTentatives) {
                await new Promise(resolve => setTimeout(resolve, 400 * tentative));
            }
        }
    }

    console.error(
        `[OPTGATEWAY WEBHOOK] L'événement #${webhookRowId} reste en statut 'erreur'. ` +
        "La notification a été conservée en base pour diagnostic et reprise."
    );
}

function planifierTraitementWebhookOptGateway(webhookRowId) {
    const tache = traiterWebhookOptGatewayAvecRelances(webhookRowId);
    tache.catch(error => {
        console.error(
            `[OPTGATEWAY WEBHOOK] Tâche asynchrone interrompue pour #${webhookRowId} :`,
            error.message
        );
    });

    if (typeof attendreApresReponseVercel === "function") {
        try {
            attendreApresReponseVercel(tache);
        } catch (error) {
            console.error(
                "[OPTGATEWAY WEBHOOK] waitUntil indisponible pour cette invocation :",
                error.message
            );
        }
    }
}

// =====================================================
// WEBHOOK OPTGATEWAY — RÉCEPTION RAPIDE ET FILE DURABLE
// URL : https://backend-clic.vercel.app/webhooks/optgateway
// =====================================================

// Vérification de routage : permet de confirmer que Vercel atteint bien Express.
// OPTGateway doit continuer à envoyer les notifications en POST.
app.get("/webhooks/optgateway", (req, res) => {
    return res.status(200).json({
        success: true,
        endpoint: "optgateway-webhook",
        method: "POST",
        ready: true
    });
});

app.post("/webhooks/optgateway", async (req, res) => {
    const secretWebhook = String(
        process.env.OPTGATEWAY_WEBHOOK_SECRET || ""
    ).trim();

    // Ne jamais accepter une notification non signée : le secret doit exister
    // dans l'environnement Vercel qui reçoit réellement l'appel.
    if (!secretWebhook) {
        console.error(
            "[OPTGATEWAY WEBHOOK] Secret absent. Définir OPTGATEWAY_WEBHOOK_SECRET dans Vercel puis redéployer."
        );
        return res.status(503).json({
            success: false,
            code: "WEBHOOK_SECRET_MISSING",
            message: "Le secret du webhook OPTgateway n'est pas configuré."
        });
    }

    if (!Buffer.isBuffer(req.body)) {
        console.error(
            `[OPTGATEWAY WEBHOOK] Corps brut indisponible. Content-Type reçu : ${req.get("Content-Type") || "absent"}.`
        );
        return res.status(400).json({
            success: false,
            code: "RAW_BODY_MISSING",
            message: "Le corps brut JSON du webhook est absent."
        });
    }

    const enteteSignature = req.get("OPTGateway-Signature") || "";
    if (!verifierSignatureOptGateway(req.body, enteteSignature, secretWebhook)) {
        console.warn(
            "[OPTGATEWAY WEBHOOK] Signature invalide ou horodatage expiré."
        );
        return res.status(400).json({
            success: false,
            code: "INVALID_SIGNATURE",
            message: "Signature OPTgateway invalide ou expirée."
        });
    }

    let evenement;
    try {
        evenement = JSON.parse(req.body.toString("utf8"));
    } catch (error) {
        console.warn("[OPTGATEWAY WEBHOOK] JSON invalide :", error.message);
        return res.status(400).json({
            success: false,
            code: "INVALID_JSON",
            message: "Le contenu JSON du webhook est invalide."
        });
    }

    if (!evenement || typeof evenement !== "object" || Array.isArray(evenement)) {
        return res.status(400).json({
            success: false,
            code: "INVALID_EVENT",
            message: "Format d'événement OPTgateway invalide."
        });
    }

    const typeEvenement = String(evenement.type || "inconnu");
    const eventId = String(
        evenement.id ||
        crypto.createHash("sha256").update(req.body).digest("hex")
    ).slice(0, 190);

    console.log(
        `[OPTGATEWAY WEBHOOK] Notification signée reçue : ${typeEvenement}; id=${eventId}.`
    );

    const donneesWebhook = evenement.data && typeof evenement.data === "object"
    ? evenement.data
    : {};

    const referenceInterneWebhook = String(donneesWebhook.reference || "").trim() || null;

    try {
const enregistrement = await enregistrerWebhookDurable(
    eventId,
    typeEvenement,
    req.body.toString('utf8'),
    referenceInterneWebhook
);

        // Le traitement métier est idempotent : même un doublon peut être
        // planifié ; la mise à jour conditionnelle empêchera le double traitement.
        planifierTraitementWebhookOptGateway(enregistrement.id);

        // OPTGateway reçoit le HTTP 200 dès que l'événement est durablement stocké.
        return res.status(200).json({
            success: true,
            received: true,
            queued: true,
            duplicate: enregistrement.duplicate,
            event: typeEvenement
        });

    } catch (error) {
        journaliserErreurWebhook("QUEUE_UNAVAILABLE", error);

        // Ne jamais accuser réception si l'événement n'a pas été stocké.
        // OPTGateway pourra alors effectuer une nouvelle tentative.
        return res.status(503).json({
            success: false,
            code: "WEBHOOK_QUEUE_UNAVAILABLE",
            message: "La notification n'a pas pu être enregistrée dans la file durable."
        });
    }
});

// Informations publiques nécessaires au bouton Google Identity Services.
app.get("/api/auth/google/config", (req, res) => {
    if (!process.env.GOOGLE_CLIENT_ID) {
        return res.status(503).json({
            success: false,
            message: "GOOGLE_CLIENT_ID n'est pas configuré dans le fichier .env."
        });
    }

    return res.json({
        success: true,
        clientId: process.env.GOOGLE_CLIENT_ID
    });
});

// Le nonce lie le jeton Google à cette tentative et réduit les risques de rejeu.
app.get("/api/auth/google/nonce", verifierOrigineNavigateur, (req, res) => {
    const nonce = crypto.randomBytes(32).toString("base64url");
    res.cookie(NOM_COOKIE_NONCE, nonce, optionsCookie(5 * 60 * 1000));
    return res.json({ success: true, nonce });
});

// Connexion et inscription Google utilisent le même point d'entrée.
app.post("/api/auth/google", verifierOrigineNavigateur, async (req, res) => {
    const credential = String(req.body.credential || "");
    const nonceCookie = lireCookie(req, NOM_COOKIE_NONCE);

    // Le nonce est à usage unique : on efface le cookie dès réception.
    effacerCookie(res, NOM_COOKIE_NONCE);

 if (!credential) {
    console.warn("[AUTH GOOGLE] Jeton Google absent.", {
        origin: req.get("Origin") || null
    });

    return res.status(400).json({
        success: false,
        code: "GOOGLE_CREDENTIAL_MISSING",
        message: "Google n'a pas transmis le jeton d'identification."
    });
}

if (!nonceCookie) {
    console.error("[AUTH GOOGLE] Cookie nonce absent.", {
        origin: req.get("Origin") || null,
        cookieHeaderPresent: Boolean(req.headers.cookie),
        sameSite: process.env.COOKIE_SAME_SITE || "Lax"
    });

    return res.status(400).json({
        success: false,
        code: "GOOGLE_NONCE_COOKIE_MISSING",
        message: "Le navigateur n'a pas transmis le cookie de sécurité. Veuillez recommencer."
    });
}

// Le nonce est à usage unique.
effacerCookie(res, NOM_COOKIE_NONCE);

    if (!process.env.GOOGLE_CLIENT_ID) {
        return res.status(503).json({
            success: false,
            message: "L'authentification Google n'est pas configurée sur le serveur."
        });
    }

    let connexion;

    try {
        const ticket = await googleClient.verifyIdToken({
            idToken: credential,
            audience: process.env.GOOGLE_CLIENT_ID
        });
        const donneesGoogle = ticket.getPayload();

        if (!donneesGoogle ||
            !donneesGoogle.sub ||
            !donneesGoogle.email ||
            donneesGoogle.email_verified !== true ||
            !["accounts.google.com", "https://accounts.google.com"].includes(donneesGoogle.iss)) {
            return res.status(401).json({
                success: false,
                message: "Google n'a pas fourni une identité vérifiée et valide."
            });
        }

        if (!donneesGoogle.nonce ||
            donneesGoogle.nonce.length !== nonceCookie.length ||
            !crypto.timingSafeEqual(Buffer.from(donneesGoogle.nonce), Buffer.from(nonceCookie))) {
            return res.status(401).json({
                success: false,
                message: "La vérification de sécurité Google a échoué. Recommencez la connexion."
            });
        }

        const email = String(donneesGoogle.email).trim().toLowerCase();
        const prenom = donneesGoogle.given_name || null;
        const nom = donneesGoogle.family_name || null;
        const nomAffiche = donneesGoogle.name || [prenom, nom].filter(Boolean).join(" ") || email;
        const photo = donneesGoogle.picture || null;

        connexion = await pool.getConnection();
        await connexion.beginTransaction();

        let utilisateurId;
        let utilisateurStatut;
        let nouveauCompte = false;

        // 1. Recherche prioritaire par l'identifiant Google stable (sub).
        const [identites] = await connexion.execute(
            `SELECT
                ia.id AS identite_id,
                ia.utilisateur_id,
                u.statut
             FROM identites_authentification ia
             INNER JOIN utilisateurs u ON u.id = ia.utilisateur_id
             WHERE ia.fournisseur = 'google'
               AND ia.identifiant_fournisseur = ?
             LIMIT 1
             FOR UPDATE`,
            [donneesGoogle.sub]
        );

        if (identites.length > 0) {
            utilisateurId = identites[0].utilisateur_id;
            utilisateurStatut = identites[0].statut;

            await connexion.execute(
                `UPDATE identites_authentification
                 SET adresse_email_fournisseur = ?,
                     email_fournisseur_verifie = TRUE,
                     nom_fournisseur = ?,
                     url_photo_fournisseur = ?,
                     derniere_connexion = NOW()
                 WHERE id = ?`,
                [email, nomAffiche, photo, identites[0].identite_id]
            );

        } else {
            // 2. Si un compte possède déjà cet e-mail, on ne le lie automatiquement
            // que lorsque Google fait autorité sur cette adresse (Gmail ou Workspace).
            const [utilisateursExistants] = await connexion.execute(
                `SELECT id, statut
                 FROM utilisateurs
                 WHERE adresse_email = ?
                 LIMIT 1
                 FOR UPDATE`,
                [email]
            );

            if (utilisateursExistants.length > 0) {
                const googleEstAutorite = email.endsWith("@gmail.com") || Boolean(donneesGoogle.hd);

                if (!googleEstAutorite) {
                    await connexion.rollback();
                    return res.status(409).json({
                        success: false,
                        message: "Un compte utilise déjà cette adresse e-mail. Une vérification supplémentaire est nécessaire avant de relier Google."
                    });
                }

                utilisateurId = utilisateursExistants[0].id;
                utilisateurStatut = utilisateursExistants[0].statut;

                await connexion.execute(
                    `INSERT INTO identites_authentification (
                        utilisateur_id, fournisseur, identifiant_fournisseur,
                        adresse_email_fournisseur, email_fournisseur_verifie,
                        nom_fournisseur, url_photo_fournisseur, derniere_connexion
                    ) VALUES (?, 'google', ?, ?, TRUE, ?, ?, NOW())`,
                    [utilisateurId, donneesGoogle.sub, email, nomAffiche, photo]
                );

            } else {
                // 3. Première connexion : création du compte CLIC.
                const [creation] = await connexion.execute(
                    `INSERT INTO utilisateurs (
                        prenom,
                        nom,
                        nom_affiche,
                        adresse_email,
                        date_verification_email,
                        url_photo_profil,
                        statut,
                        derniere_connexion
                    ) VALUES (?, ?, ?, ?, NOW(), ?, 'actif', NOW())`,
                    [prenom, nom, nomAffiche, email, photo]
                );

                utilisateurId = creation.insertId;
                utilisateurStatut = "actif";
                nouveauCompte = true;

                await connexion.execute(
                    `INSERT INTO identites_authentification (
                        utilisateur_id, fournisseur, identifiant_fournisseur,
                        adresse_email_fournisseur, email_fournisseur_verifie,
                        nom_fournisseur, url_photo_fournisseur, derniere_connexion
                    ) VALUES (?, 'google', ?, ?, TRUE, ?, ?, NOW())`,
                    [utilisateurId, donneesGoogle.sub, email, nomAffiche, photo]
                );
            }
        }

        if (utilisateurStatut !== "actif") {
            await connexion.rollback();
            return res.status(403).json({
                success: false,
                message: "Ce compte CLIC n'est pas actif. Veuillez contacter l'assistance."
            });
        }

        await connexion.execute(
            `UPDATE utilisateurs
             SET derniere_connexion = NOW(),
                 date_verification_email = COALESCE(date_verification_email, NOW())
             WHERE id = ?`,
            [utilisateurId]
        );

        // 4. Création d'une session CLIC indépendante du jeton Google.
        const jetonSession = crypto.randomBytes(32).toString("hex");
        const empreinte = empreinteJeton(jetonSession);
        const agent = String(req.get("User-Agent") || "").slice(0, 1000) || null;

        await connexion.execute(
            `INSERT INTO sessions_utilisateurs (
                utilisateur_id, empreinte_jeton, date_expiration, agent_utilisateur
             ) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 30 DAY), ?)`,
            [utilisateurId, empreinte, agent]
        );

        const [profils] = await connexion.execute(
            `SELECT id, prenom, nom, nom_affiche, adresse_email,
                    date_verification_email, telephone,
                    date_verification_telephone, url_photo_profil, statut
             FROM utilisateurs WHERE id = ? LIMIT 1`,
            [utilisateurId]
        );

        await connexion.commit();
        if (nouveauCompte) {
    await notificationService.notifierBienvenue(utilisateurId);
    }

        res.cookie(NOM_COOKIE_SESSION, jetonSession, optionsCookie(DUREE_SESSION_MS));

        return res.json({
            success: true,
            message: nouveauCompte ? "Votre compte CLIC a été créé." : "Connexion réussie.",
            nouveauCompte,
            user: presenterUtilisateur(profils[0])
        });

    } catch (error) {
        if (connexion) await connexion.rollback();
        console.error("[AUTH] Connexion Google impossible :", error.message);

        if (error && error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({
                success: false,
                message: "Ce compte est en cours de création. Veuillez recommencer dans quelques instants."
            });
        }

        const erreurBaseDeDonnees = Boolean(error && (
            String(error.code || "").startsWith("ER_") ||
            ["ECONNREFUSED", "ETIMEDOUT", "PROTOCOL_CONNECTION_LOST"].includes(error.code)
        ));

        return res.status(erreurBaseDeDonnees ? 500 : 401).json({
            success: false,
            message: erreurBaseDeDonnees
                ? "Le service CLIC ne peut pas enregistrer votre session pour le moment."
                : "Impossible de vérifier votre compte Google. Veuillez réessayer."
        });

    } finally {
        if (connexion) connexion.release();
    }
});

// Informations de l'utilisateur connecté.
app.get("/api/auth/me", exigerAuthentification, (req, res) => {
    return res.json({
        success: true,
        user: presenterUtilisateur(req.utilisateur)
    });
});

// Révocation de la session et suppression du cookie du navigateur.
app.post("/api/auth/logout", verifierOrigineNavigateur, async (req, res) => {
    const jeton = lireCookie(req, NOM_COOKIE_SESSION);

    try {
        if (jeton) {
            await pool.execute(
                `UPDATE sessions_utilisateurs
                 SET date_revocation = NOW()
                 WHERE empreinte_jeton = ? AND date_revocation IS NULL`,
                [empreinteJeton(jeton)]
            );
        }

        effacerCookie(res, NOM_COOKIE_SESSION);
        return res.json({ success: true, message: "Déconnexion réussie." });
    } catch (error) {
        console.error("[AUTH] Erreur de déconnexion :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de terminer la session."
        });
    }
});


// =====================================================
// 1 ter. PROFIL UTILISATEUR, BÉNÉFICIAIRES ET PRÉFÉRENCES
// =====================================================

// Téléphone RDC : stockage au format local 0XXXXXXXXX.
function normaliserTelephoneRDC(valeur) {
    let chiffres = String(valeur || "").replace(/\D/g, "");

    if (chiffres.startsWith("243") && chiffres.length === 12) {
        chiffres = `0${chiffres.slice(3)}`;
    }

    return chiffres;
}

function presenterBeneficiaire(ligne) {
    return {
        id: Number(ligne.id),
        name: ligne.nom,
        phone: ligne.telephone,
        favorite: Boolean(ligne.est_favori),
        createdAt: convertirDateISO(ligne.date_creation),
        updatedAt: convertirDateISO(ligne.date_mise_a_jour)
    };
}

// Modifier uniquement les informations CLIC.
// L'e-mail reste géré et vérifié par Google.
app.patch("/api/profile", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
    const firstName = String(req.body.firstName || "").trim();
    const lastName = String(req.body.lastName || "").trim();
    const telephoneBrut = String(req.body.phone || "").trim();
    const telephone = telephoneBrut
        ? normaliserTelephoneRDC(telephoneBrut)
        : null;

    if (firstName.length > 100 || lastName.length > 100) {
        return res.status(400).json({
            success: false,
            message: "Le prénom et le nom ne peuvent pas dépasser 100 caractères."
        });
    }

    if (!firstName && !lastName) {
        return res.status(400).json({
            success: false,
            message: "Veuillez renseigner au moins le prénom ou le nom."
        });
    }

    if (telephone && !/^\d{10}$/.test(telephone)) {
        return res.status(400).json({
            success: false,
            message: "Le numéro doit contenir 10 chiffres au format local RDC."
        });
    }

    const nomAffiche =
        [firstName, lastName].filter(Boolean).join(" ") ||
        req.utilisateur.adresse_email;

    const telephoneAChange =
        (req.utilisateur.telephone || null) !== telephone;

    try {
        await pool.execute(
            `UPDATE utilisateurs
             SET prenom = ?,
                 nom = ?,
                 nom_affiche = ?,
                 telephone = ?,
                 date_verification_telephone =
                    CASE WHEN ? = 1 THEN NULL ELSE date_verification_telephone END
             WHERE id = ?`,
            [
                firstName || null,
                lastName || null,
                nomAffiche,
                telephone,
                telephoneAChange ? 1 : 0,
                req.utilisateur.id
            ]
        );

        const [profils] = await pool.execute(
            `SELECT id, prenom, nom, nom_affiche, adresse_email,
                    date_verification_email, telephone,
                    date_verification_telephone, url_photo_profil
             FROM utilisateurs
             WHERE id = ?
             LIMIT 1`,
            [req.utilisateur.id]
        );

        return res.json({
            success: true,
            message: "Profil mis à jour.",
            user: presenterUtilisateur(profils[0])
        });

    } catch (error) {
        console.error("[PROFIL] Mise à jour impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible d'enregistrer vos informations."
        });
    }
});

// -------------------------
// Bénéficiaires du compte
// -------------------------

app.get("/api/beneficiaries", exigerAuthentification, async (req, res) => {
    try {
        const [lignes] = await pool.execute(
            `SELECT id, nom, telephone, est_favori, date_creation, date_mise_a_jour
             FROM beneficiaires
             WHERE utilisateur_id = ?
             ORDER BY est_favori DESC, nom ASC, id ASC`,
            [req.utilisateur.id]
        );

        return res.json({
            success: true,
            beneficiaries: lignes.map(presenterBeneficiaire)
        });
    } catch (error) {
        console.error("[BENEFICIAIRES] Lecture impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de charger vos bénéficiaires."
        });
    }
});

app.post("/api/beneficiaries", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
    const name = String(req.body.name || "").trim();
    const phone = normaliserTelephoneRDC(req.body.phone);
    const favorite = req.body.favorite === true;

    if (!name || name.length > 150) {
        return res.status(400).json({
            success: false,
            message: "Le nom du bénéficiaire est obligatoire (150 caractères maximum)."
        });
    }

    if (!/^\d{10}$/.test(phone)) {
        return res.status(400).json({
            success: false,
            message: "Le numéro du bénéficiaire doit contenir 10 chiffres."
        });
    }

    let connexion;

    try {
        connexion = await pool.getConnection();
        await connexion.beginTransaction();

        // Plusieurs bénéficiaires peuvent être favoris simultanément.
        // On conserve donc les favoris déjà définis pour ce compte.

        const [creation] = await connexion.execute(
            `INSERT INTO beneficiaires (
                utilisateur_id, nom, telephone, est_favori
             ) VALUES (?, ?, ?, ?)`,
            [req.utilisateur.id, name, phone, favorite]
        );

        const [lignes] = await connexion.execute(
            `SELECT id, nom, telephone, est_favori, date_creation, date_mise_a_jour
             FROM beneficiaires
             WHERE id = ? AND utilisateur_id = ?
             LIMIT 1`,
            [creation.insertId, req.utilisateur.id]
        );

        await connexion.commit();

        return res.status(201).json({
            success: true,
            beneficiary: presenterBeneficiaire(lignes[0])
        });

    } catch (error) {
        if (connexion) await connexion.rollback();

        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({
                success: false,
                message: "Ce numéro est déjà enregistré dans vos bénéficiaires."
            });
        }

        console.error("[BENEFICIAIRES] Création impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible d'enregistrer ce bénéficiaire."
        });
    } finally {
        if (connexion) connexion.release();
    }
});

app.put("/api/beneficiaries/:id", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
    const id = Number(req.params.id);
    const name = String(req.body.name || "").trim();
    const phone = normaliserTelephoneRDC(req.body.phone);
    const favorite = req.body.favorite === true;

    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
            success: false,
            message: "Identifiant de bénéficiaire invalide."
        });
    }

    if (!name || name.length > 150 || !/^\d{10}$/.test(phone)) {
        return res.status(400).json({
            success: false,
            message: "Vérifiez le nom et le numéro du bénéficiaire."
        });
    }

    let connexion;

    try {
        connexion = await pool.getConnection();
        await connexion.beginTransaction();

        const [existants] = await connexion.execute(
            `SELECT id FROM beneficiaires
             WHERE id = ? AND utilisateur_id = ?
             LIMIT 1 FOR UPDATE`,
            [id, req.utilisateur.id]
        );

        if (existants.length === 0) {
            await connexion.rollback();
            return res.status(404).json({
                success: false,
                message: "Bénéficiaire introuvable."
            });
        }

        // La modification du favori ne doit concerner que ce bénéficiaire.
        // Les autres numéros favoris du compte restent inchangés.

        await connexion.execute(
            `UPDATE beneficiaires
             SET nom = ?, telephone = ?, est_favori = ?
             WHERE id = ? AND utilisateur_id = ?`,
            [name, phone, favorite, id, req.utilisateur.id]
        );

        const [lignes] = await connexion.execute(
            `SELECT id, nom, telephone, est_favori, date_creation, date_mise_a_jour
             FROM beneficiaires
             WHERE id = ? AND utilisateur_id = ?
             LIMIT 1`,
            [id, req.utilisateur.id]
        );

        await connexion.commit();

        return res.json({
            success: true,
            beneficiary: presenterBeneficiaire(lignes[0])
        });

    } catch (error) {
        if (connexion) await connexion.rollback();

        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({
                success: false,
                message: "Ce numéro est déjà enregistré dans vos bénéficiaires."
            });
        }

        console.error("[BENEFICIAIRES] Modification impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de modifier ce bénéficiaire."
        });
    } finally {
        if (connexion) connexion.release();
    }
});

app.delete("/api/beneficiaries/:id", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
            success: false,
            message: "Identifiant de bénéficiaire invalide."
        });
    }

    try {
        const [resultat] = await pool.execute(
            `DELETE FROM beneficiaires
             WHERE id = ? AND utilisateur_id = ?`,
            [id, req.utilisateur.id]
        );

        if (resultat.affectedRows === 0) {
            return res.status(404).json({
                success: false,
                message: "Bénéficiaire introuvable."
            });
        }

        return res.json({
            success: true,
            message: "Bénéficiaire supprimé."
        });
    } catch (error) {
        console.error("[BENEFICIAIRES] Suppression impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de supprimer ce bénéficiaire."
        });
    }
});

// -------------------------
// Préférences utilisateur
// La table est créée automatiquement au démarrage du backend.
// -------------------------

function exigerThor(req, res, next) {
    const secretAttendu = process.env.THOR_API_TOKEN;
    const autorisation = req.get("Authorization") || "";

    const prefixe = "Bearer ";
    const jeton = autorisation.startsWith(prefixe)
        ? autorisation.slice(prefixe.length)
        : "";

    if (!secretAttendu || !jeton) {
        return res.status(401).json({
            success: false,
            message: "Accès Thor non autorisé."
        });
    }

    const fourni = Buffer.from(jeton);
    const attendu = Buffer.from(secretAttendu);

    if (
        fourni.length !== attendu.length ||
        !crypto.timingSafeEqual(fourni, attendu)
    ) {
        return res.status(401).json({
            success: false,
            message: "Accès Thor non autorisé."
        });
    }

    next();
}


function presenterPreferences(ligne) {
    return {
        notificationsConfirmation: Boolean(ligne.notifications_confirmation),
        notificationsEchecs: Boolean(ligne.notifications_echecs),
        notificationsCommerciales: Boolean(ligne.notifications_commerciales)
    };
}

async function obtenirOuCreerPreferences(utilisateurId) {
    await pool.execute(
        `INSERT IGNORE INTO preferences_utilisateurs (
            utilisateur_id,
            notifications_confirmation,
            notifications_echecs,
            notifications_commerciales
         ) VALUES (?, TRUE, TRUE, FALSE)`,
        [utilisateurId]
    );

    const [lignes] = await pool.execute(
        `SELECT notifications_confirmation,
                notifications_echecs,
                notifications_commerciales
         FROM preferences_utilisateurs
         WHERE utilisateur_id = ?
         LIMIT 1`,
        [utilisateurId]
    );

    return lignes[0];
}

app.get("/api/preferences", exigerAuthentification, async (req, res) => {
    try {
        const preferences = await obtenirOuCreerPreferences(req.utilisateur.id);
        return res.json({
            success: true,
            preferences: presenterPreferences(preferences)
        });
    } catch (error) {
        console.error("[PREFERENCES] Lecture impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de charger vos préférences."
        });
    }
});

app.patch("/api/preferences", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
    const correspondances = {
        notificationsConfirmation: "notifications_confirmation",
        notificationsEchecs: "notifications_echecs",
        notificationsCommerciales: "notifications_commerciales"
    };

    const modifications = [];

    for (const [cleAPI, colonneSQL] of Object.entries(correspondances)) {
        if (Object.prototype.hasOwnProperty.call(req.body, cleAPI)) {
            if (typeof req.body[cleAPI] !== "boolean") {
                return res.status(400).json({
                    success: false,
                    message: `La préférence ${cleAPI} doit être un booléen.`
                });
            }

            modifications.push({
                colonne: colonneSQL,
                valeur: req.body[cleAPI]
            });
        }
    }

    if (modifications.length === 0) {
        return res.status(400).json({
            success: false,
            message: "Aucune préférence valide à enregistrer."
        });
    }

    try {
        await obtenirOuCreerPreferences(req.utilisateur.id);

        const affectations = modifications.map(item => `${item.colonne} = ?`).join(", ");
        const valeurs = modifications.map(item => item.valeur);

        await pool.execute(
            `UPDATE preferences_utilisateurs
             SET ${affectations}
             WHERE utilisateur_id = ?`,
            [...valeurs, req.utilisateur.id]
        );

        const preferences = await obtenirOuCreerPreferences(req.utilisateur.id);

        return res.json({
            success: true,
            message: "Préférences enregistrées.",
            preferences: presenterPreferences(preferences)
        });
    } catch (error) {
        console.error("[PREFERENCES] Enregistrement impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible d'enregistrer vos préférences."
        });
    }
});

// -------------------------
// Sessions CLIC : consultation et révocation des autres appareils
// -------------------------

app.get("/api/auth/sessions", exigerAuthentification, async (req, res) => {
    try {
        const [lignes] = await pool.execute(
            `SELECT id, agent_utilisateur, date_creation,
                    date_expiration, date_revocation,
                    (date_expiration <= NOW()) AS est_expire
             FROM sessions_utilisateurs
             WHERE utilisateur_id = ?
             ORDER BY date_creation DESC
             LIMIT 20`,
            [req.utilisateur.id]
        );

        const sessions = lignes.map(ligne => ({
            id: Number(ligne.id),
            current: Number(ligne.id) === Number(req.sessionId),
            userAgent: ligne.agent_utilisateur || "",
            createdAt: convertirDateISO(ligne.date_creation),
            expiresAt: convertirDateISO(ligne.date_expiration),
            revokedAt: convertirDateISO(ligne.date_revocation),
            status: ligne.date_revocation
                ? "revoked"
                : Boolean(ligne.est_expire)
                    ? "expired"
                    : "active"
        }));

        return res.json({ success: true, sessions });
    } catch (error) {
        console.error("[SESSIONS] Lecture impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de consulter les sessions CLIC."
        });
    }
});

app.delete("/api/auth/sessions/:id", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
            success: false,
            message: "Identifiant de session invalide."
        });
    }

    if (id === Number(req.sessionId)) {
        return res.status(400).json({
            success: false,
            message: "Vous ne pouvez pas révoquer la session que vous utilisez actuellement."
        });
    }

    try {
        const [resultat] = await pool.execute(
            `UPDATE sessions_utilisateurs
             SET date_revocation = NOW()
             WHERE id = ?
               AND utilisateur_id = ?
               AND date_revocation IS NULL`,
            [id, req.utilisateur.id]
        );

        if (resultat.affectedRows === 0) {
            return res.status(404).json({
                success: false,
                message: "Session introuvable ou déjà révoquée."
            });
        }

        return res.json({
            success: true,
            message: "Session CLIC révoquée."
        });
    } catch (error) {
        console.error("[SESSIONS] Révocation impossible :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de révoquer cette session."
        });
    }
});

// =====================================================
// 2. DONNÉES INITIALES : RÉSEAUX ET TYPES D'OFFRES
// =====================================================
// Ces données sont enregistrées automatiquement dans MySQL
// au démarrage. Les insertions sont répétables sans créer
// de doublons grâce aux contraintes UNIQUE de la base.

const DONNEES_RESEAUX = [
    { code: "vodacom", nom: "Vodacom" },
    { code: "airtel", nom: "Airtel" },
    { code: "orange", nom: "Orange" },
    { code: "africell", nom: "Africell" }
];

const DONNEES_TYPES_OFFRES = [
    { code: "credit", nom: "Crédit" },
    { code: "internet", nom: "Internet" },
    { code: "minutes", nom: "Minutes" },
    { code: "sms", nom: "SMS" }
];

// =====================================================
// 3. DONNÉES INITIALES : OFFRES ACTUELLEMENT CONFIGURÉES
// =====================================================
// Les montants et prix ci-dessous proviennent du OFFERS_DB
// présent dans app.js. Les montants opérateur sont les valeurs
// transmises au code USSD, et non le prix payé par le client.
// Les offres minutes et SMS ne sont pas insérées : aucune offre
// correspondante n'est actuellement configurée dans app.js.

const DONNEES_OFFRES = [
    // VODACOM — INTERNET
    {
        code: "v_i_1", reseau: "vodacom", type: "internet",
        nom: "200 MB", montant: 30, unite: "unités", prix: 1000, validite: "72h"
    },
    {
        code: "v_i_2", reseau: "vodacom", type: "internet",
        nom: "2.5 GB", montant: 120, unite: "unités", prix: 2000, validite: "48h"
    },

    // VODACOM — CRÉDIT
    {
        code: "v_c_1", reseau: "vodacom", type: "credit",
        nom: "Crédit 15 u", montant: 15, unite: "unités", prix: 500, validite: "Standard"
    },

    // AIRTEL — INTERNET
    {
        code: "a_i_1", reseau: "airtel", type: "internet",
        nom: "1.2 GB", montant: 1000, unite: "unités", prix: 1000, validite: "24h"
    },
    {
        code: "a_i_2", reseau: "airtel", type: "internet",
        nom: "3 GB", montant: 2000, unite: "unités", prix: 2000, validite: "7 Jours"
    },

    // AIRTEL — CRÉDIT
    {
        code: "a_c_1", reseau: "airtel", type: "credit",
        nom: "Crédit", montant: 1000, unite: "unités", prix: 1000, validite: "Standard"
    },

    // ORANGE — INTERNET
    {
        code: "o_i_1", reseau: "orange", type: "internet",
        nom: "1 GB", montant: 1000, unite: "unités", prix: 1000, validite: "3 Jours"
    },
    {
        code: "o_i_2", reseau: "orange", type: "internet",
        nom: "4 GB", montant: 3000, unite: "unités", prix: 3000, validite: "7 Jours"
    },

    // ORANGE — CRÉDIT
    {
        code: "o_c_1", reseau: "orange", type: "credit",
        nom: "Crédit", montant: 1000, unite: "unités", prix: 1000, validite: "Standard"
    },

    // AFRICELL — INTERNET
    {
        code: "af_i_1", reseau: "africell", type: "internet",
        nom: "2 GB", montant: 1000, unite: "unités", prix: 1000, validite: "24h"
    },
    {
        code: "af_i_2", reseau: "africell", type: "internet",
        nom: "5 GB", montant: 2000, unite: "unités", prix: 2000, validite: "7 Jours"
    },

    // AFRICELL — CRÉDIT
    {
        code: "af_c_1", reseau: "africell", type: "credit",
        nom: "Crédit", montant: 1000, unite: "unités", prix: 1000, validite: "Standard"
    }
];

// =====================================================
// 4. INITIALISATION DU CATALOGUE MYSQL
// =====================================================

async function initialiserCatalogue() {
    const connexion = await pool.getConnection();

    try {
        await connexion.beginTransaction();

        for (const reseau of DONNEES_RESEAUX) {
            await connexion.execute(
                `INSERT INTO reseaux (code, nom, actif)
                 VALUES (?, ?, TRUE)
                 ON DUPLICATE KEY UPDATE
                    code = VALUES(code)`,
                [reseau.code, reseau.nom]
            );
        }

        for (const type of DONNEES_TYPES_OFFRES) {
            await connexion.execute(
                `INSERT INTO types_offres (code, nom, actif)
                 VALUES (?, ?, TRUE)
                 ON DUPLICATE KEY UPDATE
                    code = VALUES(code)`,
                [type.code, type.nom]
            );
        }

        const [reseaux] = await connexion.execute(
            "SELECT id, code FROM reseaux"
        );
        const [types] = await connexion.execute(
            "SELECT id, code FROM types_offres"
        );

        const identifiantsReseaux = new Map(
            reseaux.map(item => [item.code, item.id])
        );
        const identifiantsTypes = new Map(
            types.map(item => [item.code, item.id])
        );

        for (const offre of DONNEES_OFFRES) {
            const reseauId = identifiantsReseaux.get(offre.reseau);
            const typeId = identifiantsTypes.get(offre.type);

            if (!reseauId || !typeId) {
                throw new Error(
                    `Réseau ou type introuvable pour l'offre ${offre.code}.`
                );
            }

            await connexion.execute(
                `INSERT INTO offres (
                    code,
                    reseau_id,
                    type_offre_id,
                    nom,
                    montant_operateur,
                    libelle_unite,
                    prix_vente_fc,
                    validite,
                    actif
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE)
                ON DUPLICATE KEY UPDATE
                    code = VALUES(code)`,
                [
                    offre.code,
                    reseauId,
                    typeId,
                    offre.nom,
                    offre.montant,
                    offre.unite,
                    offre.prix,
                    offre.validite
                ]
            );
        }

        await connexion.commit();
        console.log(
            `[MYSQL] Catalogue initialisé : ${DONNEES_RESEAUX.length} réseaux, ` +
            `${DONNEES_TYPES_OFFRES.length} types et ${DONNEES_OFFRES.length} offres.`
        );

    } catch (error) {
        await connexion.rollback();
        throw error;
    } finally {
        connexion.release();
    }
}

// =====================================================
// 5. CONFIGURATION DES CODES USSD
// =====================================================
// Ne jamais enregistrer ni afficher la chaîne USSD complète :
// elle contient le PIN Voda-E injecté depuis le fichier .env.

const PREFIXES_RESEAUX = {
    vodacom: ["081", "082", "083", "086"],
    airtel: ["099", "097"],
    orange: ["089", "084", "085"],
    africell: ["090", "080"]
};

const CONFIG_USSD = {
    vodacom: {
        credit: {
            code: "*1117*01*{PIN}*{NUMERO}*{UNITES}#"
        },
        internet: {
            code: "*1117*17*{PIN}*{NUMERO}*{UNITES}#"
        }
    },
    airtel: {
        credit: { code: null },
        internet: { code: null }
    },
    orange: {
        credit: { code: null },
        internet: { code: null }
    },
    africell: {
        credit: { code: null },
        internet: { code: null }
    }
};

function construireUSSD(reseau, type, telephone, montant) {
    const configurationReseau = CONFIG_USSD[reseau];

    if (!configurationReseau) {
        throw new Error(`Réseau non configuré : ${reseau}`);
    }

    const configurationType = configurationReseau[type];

    if (!configurationType || !configurationType.code) {
        throw new Error(
            `Code USSD non configuré pour ${reseau} / ${type}`
        );
    }

    if (reseau === "vodacom" && ["credit", "internet"].includes(type)) {
        const pin = process.env.VODA_E_PIN;

        if (!pin || !/^\d+$/.test(pin)) {
            throw new Error(
                "PIN Voda-E absent ou invalide. Vérifiez VODA_E_PIN dans le fichier .env."
            );
        }

        return configurationType.code
            .replace("{PIN}", pin)
            .replace("{NUMERO}", String(telephone).trim())
            .replace("{UNITES}", String(montant).trim());
    }

    return `${configurationType.code}${telephone}*${montant}#`;
}

// =====================================================
// 6. OUTILS COMMUNS POUR LES COMMANDES
// =====================================================

const STATUTS_API = {
    en_attente: "pending",
    en_cours: "processing",
    terminee: "completed",
    echouee: "failed"
};

function convertirDateISO(valeur) {
    if (!valeur) return null;
    const date = valeur instanceof Date ? valeur : new Date(valeur);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function presenterCommande(ligne) {
    const statutTache = ligne.statut_tache || null;
    const statutCommande = ligne.statut;
    const tacheRecue = ["prise_en_charge", "terminee", "echouee"].includes(statutTache);
    const tacheExecutee = ["terminee", "echouee"].includes(statutTache);

    return {
        id: Number(ligne.id),
        publicId: ligne.reference_publique,
        phone: ligne.telephone_destinataire,
        amount: Number(ligne.montant_operateur),
        network: ligne.code_reseau,
        offerId: ligne.code_offre_enregistre,
        type: ligne.code_type,
        price: Number(ligne.prix_vente_fc),
        modeAchat: ligne.mode_achat || "vente_unique",
        abonnementId: ligne.abonnement_id ? Number(ligne.abonnement_id) : null,
        status: STATUTS_API[statutCommande] || statutCommande,
        createdAt: convertirDateISO(ligne.date_creation),
        thor: {
            received: tacheRecue,
            executed: tacheExecutee
        },
        result: ligne.message_resultat
            ? {
                success: statutCommande === "terminee",
                message: ligne.message_resultat,
                receivedAt: convertirDateISO(ligne.date_completion)
            }
            : null
    };
}

const REQUETE_COMMANDE = `
    SELECT
        c.id,
        c.reference_publique,
        c.telephone_destinataire,
        c.montant_operateur,
        c.prix_vente_fc,
        c.mode_achat,
        c.abonnement_id,
        c.statut,
        c.message_resultat,
        c.date_creation,
        c.date_completion,
        c.code_offre_enregistre,
        r.code AS code_reseau,
        t.code AS code_type,
        tt.statut AS statut_tache
    FROM commandes c
    INNER JOIN reseaux r ON r.id = c.reseau_id
    INNER JOIN types_offres t ON t.id = c.type_offre_id
    LEFT JOIN taches_thor tt ON tt.commande_id = c.id
`;

// =====================================================
// 7. GET /api/offers
// Lire les offres directement depuis MySQL.
// =====================================================

app.get("/api/offers", async (req, res) => {
    try {
        const { network, type } = req.query;

        if (!network || !type) {
            return res.status(400).json({
                success: false,
                message: "Le réseau et le type d'offre sont obligatoires."
            });
        }

        const [offres] = await pool.execute(
            `SELECT
                o.code,
                o.nom,
                o.validite,
                o.montant_operateur,
                o.prix_vente_fc
             FROM offres o
             INNER JOIN reseaux r ON r.id = o.reseau_id
             INNER JOIN types_offres t ON t.id = o.type_offre_id
             WHERE r.code = ?
               AND t.code = ?
               AND r.actif = TRUE
               AND t.actif = TRUE
               AND o.actif = TRUE
             ORDER BY o.prix_vente_fc ASC, o.id ASC`,
            [String(network), String(type)]
        );

        return res.json({
            success: true,
            count: offres.length,
            offers: offres.map(offre => ({
                id: offre.code,
                title: offre.nom,
                duration: offre.validite || "",
                price: `${new Intl.NumberFormat("fr-FR").format(Number(offre.prix_vente_fc))} FC`,
                amount: Number(offre.montant_operateur)
            }))
        });

    } catch (error) {
        console.error("[MYSQL] Erreur GET /api/offers :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de charger les offres."
        });
    }
});

function obtenirConfigurationCheckoutCommande(montantFC) {
    const client = optgateway;

    if (!client || typeof client.checkout?.sessions?.create !== "function") {
        return {
            erreur: "Le service de paiement OPTgateway n'est pas initialisé. Vérifiez OPTGATEWAY_KEY et le chargement du SDK."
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
        return { erreur: "OPTGATEWAY_RETURN_URL doit être une URL absolue valide vers la page CLIC qui charge app.js." };
    }

    const estProduction =
        process.env.NODE_ENV === "production" ||
        process.env.VERCEL_ENV === "production";

    if (
        !["https:", "http:"].includes(urlRetour.protocol) ||
        (estProduction && urlRetour.protocol !== "https:")
    ) {
        return { erreur: "L'URL de retour OPTgateway doit utiliser HTTPS en production." };
    }

    if (!ORIGINES_AUTORISEES.has(urlRetour.origin)) {
        return { erreur: "L'origine de OPTGATEWAY_RETURN_URL doit également figurer dans FRONTEND_ORIGINS." };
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
            erreur: "Configurez OPTGATEWAY_METHODS avec les moyens actifs sur votre compte : illicocash, mobile_money, card et/ou pepele."
        };
    }

    // Sous 1 000 CDF, seuls les moyens sans ce minimum sont proposés.
    // Dans la configuration CLIC existante, il s'agit de Pepele Mobile.
    const methods = Number(montantFC) < 1000
        ? methodesConfigurees.filter(item => item === "pepele")
        : methodesConfigurees;

    if (methods.length === 0) {
        return {
            erreur: `Le montant de ${montantFC} CDF est inférieur au minimum des moyens de paiement configurés. Activez pepele pour ces petites offres.`,
            code: "MONTANT_SOUS_MINIMUM_OPTGATEWAY"
        };
    }

    const urlAnnulationBrute = String(process.env.OPTGATEWAY_CANCEL_URL || "").trim();
    let cancelUrl = null;

    if (urlAnnulationBrute) {
        try {
            const urlAnnulation = new URL(urlAnnulationBrute);
            if (
                !["https:", "http:"].includes(urlAnnulation.protocol) ||
                (estProduction && urlAnnulation.protocol !== "https:")
            ) {
                return { erreur: "OPTGATEWAY_CANCEL_URL doit utiliser HTTPS en production." };
            }
            if (!ORIGINES_AUTORISEES.has(urlAnnulation.origin)) {
                return { erreur: "L'origine de OPTGATEWAY_CANCEL_URL doit figurer dans FRONTEND_ORIGINS." };
            }
            cancelUrl = urlAnnulation.toString();
        } catch (_) {
            return { erreur: "OPTGATEWAY_CANCEL_URL doit contenir une URL absolue valide." };
        }
    }

    return {
        client,
        returnUrl: urlRetour.toString(),
        cancelUrl,
        methods
    };
}

function construireURLRetourCommande(urlBase, referenceCommande, annulee = false) {
    const url = new URL(urlBase);
    url.searchParams.set("clic_order", referenceCommande);
    url.searchParams.set("clic_payment_return", "1");
    if (annulee) url.searchParams.set("clic_cancel", "1");
    return url.toString();
}

// =====================================================
// 8. POST /api/orders
// Enregistrer une commande dans commandes, taches_thor
// et evenements_commandes.
// La commande est associée à l'utilisateur authentifié.
// =====================================================

app.post("/api/orders", verifierOrigineNavigateur, exigerAuthentification, async (req, res) => {
    console.log("\n[API] Nouvelle commande avec paiement requis reçue.");

    const telephoneBrut = String(req.body.phone || "");
    let telephone = telephoneBrut.replace(/\D/g, "");
    const { network, offerId, type } = req.body;

    if (telephone.startsWith("243") && telephone.length === 12) {
        telephone = `0${telephone.slice(3)}`;
    }

    if (!/^\d{10}$/.test(telephone)) {
        return res.status(400).json({
            success: false,
            message: "Le numéro à recharger doit contenir 10 chiffres."
        });
    }

    if (!network || !offerId || !type) {
        return res.status(400).json({
            success: false,
            message: "Le réseau, le type et l'offre sont obligatoires."
        });
    }

    const prefixesAutorises = PREFIXES_RESEAUX[network];
    if (!prefixesAutorises || !prefixesAutorises.includes(telephone.slice(0, 3))) {
        return res.status(400).json({
            success: false,
            message: "Le numéro ne correspond pas au réseau sélectionné."
        });
    }

    let connexion;
    let commandeId;
    let referencePublique;
    let referencePaiement;
    let offre;
    let prixVente;
    let configurationCheckout;

    try {
        const [lignesOffre] = await pool.execute(
            `SELECT
                o.id AS offre_id,
                o.code AS code_offre,
                o.montant_operateur,
                o.prix_vente_fc,
                r.id AS reseau_id,
                r.code AS code_reseau,
                t.id AS type_offre_id,
                t.code AS code_type
             FROM offres o
             INNER JOIN reseaux r ON r.id = o.reseau_id
             INNER JOIN types_offres t ON t.id = o.type_offre_id
             WHERE o.code = ?
               AND r.code = ?
               AND t.code = ?
               AND o.actif = TRUE
               AND r.actif = TRUE
               AND t.actif = TRUE
             LIMIT 1`,
            [String(offerId), String(network), String(type)]
        );

        if (lignesOffre.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Cette offre n'existe pas ou n'est plus disponible."
            });
        }

        offre = lignesOffre[0];
        const montantOperateur = Number(offre.montant_operateur);
        prixVente = Number(offre.prix_vente_fc);

        if (!Number.isSafeInteger(prixVente) || prixVente <= 0) {
            return res.status(422).json({
                success: false,
                message: "Le prix de cette offre ne permet pas de créer un paiement CDF valide."
            });
        }

        // Refuser avant paiement une offre dont la configuration USSD est absente.
        try {
            construireUSSD(
                offre.code_reseau,
                offre.code_type,
                telephone,
                montantOperateur
            );
        } catch (error) {
            return res.status(501).json({ success: false, message: error.message });
        }

        // Vérifier l'accès OPTgateway avant de créer une commande en base.
        configurationCheckout = obtenirConfigurationCheckoutCommande(prixVente);
        if (configurationCheckout.erreur) {
            const code = configurationCheckout.code || "OPTGATEWAY_NOT_CONFIGURED";
            return res.status(code === "MONTANT_SOUS_MINIMUM_OPTGATEWAY" ? 422 : 503).json({
                success: false,
                code,
                message: configurationCheckout.erreur
            });
        }

        referencePublique = crypto.randomUUID();
        referencePaiement = crypto.randomUUID();

        connexion = await pool.getConnection();
        await connexion.beginTransaction();

        await connexion.execute(
            "SELECT id FROM utilisateurs WHERE id = ? FOR UPDATE",
            [req.utilisateur.id]
        );

        const abonnementActif = await abonnementService.obtenirAbonnementActif(
            connexion,
            req.utilisateur.id,
            true
        );

        let modeAchat = "vente_unique";
        let abonnementId = null;

        if (abonnementActif) {
            modeAchat = "abonnement";
            abonnementId = Number(abonnementActif.id);
        } else {
            const dejaAchetee = await abonnementService.achatUniqueDejaEffectue(
                connexion,
                req.utilisateur.id,
                offre.offre_id
            );

            if (dejaAchetee) {
                await connexion.rollback();
                await notificationService.notifierVenteUniqueBloquee(
                req.utilisateur.id,
                offre.offre_id,
                offre.code_offre);

                return res.status(409).json({
                    success: false,
                    code: "OFFRE_DEJA_ACHETEE_AUJOURDHUI",
                    message: "Vous avez déjà acheté cette offre aujourd'hui. Sans abonnement, une même offre est limitée à un achat par jour. Pour effectuer plusieurs achats le même jour, une formule PEPELE ou SELEKELE doit être active après confirmation du paiement."
                });
            }
        }

        const [resultatInsertion] = await connexion.execute(
            `INSERT INTO commandes (
                reference_publique,
                utilisateur_id,
                beneficiaire_id,
                telephone_destinataire,
                reseau_id,
                offre_id,
                code_offre_enregistre,
                type_offre_id,
                montant_operateur,
                prix_vente_fc,
                mode_achat,
                abonnement_id,
                statut
            ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'en_attente')`,
            [
                referencePublique,
                req.utilisateur.id,
                telephone,
                offre.reseau_id,
                offre.offre_id,
                offre.code_offre,
                offre.type_offre_id,
                montantOperateur,
                prixVente,
                modeAchat,
                abonnementId
            ]
        );

        commandeId = Number(resultatInsertion.insertId);

        await connexion.execute(
            `INSERT INTO paiements_commandes (
                commande_id, reference_interne, montant_fc, statut
             ) VALUES (?, ?, ?, 'en_attente')`,
            [commandeId, referencePaiement, prixVente]
        );

        // Important : aucune insertion dans taches_thor ici.
        await connexion.execute(
            `INSERT INTO evenements_commandes (
                commande_id, acteur, ancien_statut, nouveau_statut, message
             ) VALUES (?, 'api', NULL, 'en_attente', ?)`,
            [commandeId, "Commande créée. En attente de confirmation du paiement OPTgateway ; aucune tâche Thor n'est disponible."]
        );

        await connexion.commit();

    } catch (error) {
        if (connexion) await connexion.rollback();
        console.error("[ERREUR] POST /api/orders — création SQL :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible d'enregistrer la commande et sa demande de paiement."
        });
    } finally {
        if (connexion) connexion.release();
    }

    // La commande et sa référence de paiement existent déjà avant l'appel réseau.
    // Un webhook très rapide pourra donc toujours retrouver la commande.
    try {
        const donneesSession = {
            amount: String(prixVente),
            currency: "CDF",
            reference: referencePaiement,
            description: `Recharge CLIC ${offre.code_reseau} - ${offre.code_offre}`,
            methods: configurationCheckout.methods,
            return_url: construireURLRetourCommande(
                configurationCheckout.returnUrl,
                referencePublique,
                false
            ),
            metadata: {
                application: "CLIC",
                type: "order",
                order_id: String(commandeId),
                order_reference: referencePublique
            }
        };

        if (configurationCheckout.cancelUrl) {
            donneesSession.cancel_url = construireURLRetourCommande(
                configurationCheckout.cancelUrl,
                referencePublique,
                true
            );
        }

        const session = await configurationCheckout.client.checkout.sessions.create(
            donneesSession
        );

        const checkoutUrl = String(session?.url || "").trim();
        const sessionId = String(session?.id || "").trim();

        if (!checkoutUrl || !sessionId) {
            throw new Error("OPTgateway n'a pas retourné l'identifiant et l'URL de la session de paiement.");
        }

        const urlSession = new URL(checkoutUrl);
        if (urlSession.protocol !== "https:") {
            throw new Error("L'URL de paiement OPTgateway doit utiliser HTTPS.");
        }

        // session_id sert au diagnostic, mais ne conditionne pas le paiement :
        // si son enregistrement échoue, le lien de paiement reste utilisable.
        try {
            await pool.execute(
                `UPDATE paiements_commandes
                 SET session_id = ?
                 WHERE reference_interne = ?`,
                [sessionId, referencePaiement]
            );
        } catch (erreurSessionId) {
            console.error(
                `[OPTGATEWAY] Session créée pour la commande #${commandeId}, mais son identifiant n'a pas pu être sauvegardé :`,
                erreurSessionId.message
            );
        }

        console.log(`[COMMANDE] #${commandeId} enregistrée ; session OPTgateway créée. Tâche Thor non encore créée.`);

        return res.status(201).json({
            success: true,
            message: "Commande enregistrée. Le paiement est obligatoire avant toute recharge.",
            order: {
                id: commandeId,
                publicId: referencePublique,
                status: "awaiting_payment"
            },
            payment: {
                referenceInterne: referencePaiement,
                amountFC: prixVente,
                status: "pending",
                provider: "optgateway",
                sessionId,
                checkoutUrl
            }
        });

    } catch (error) {
        console.error("[OPTGATEWAY] Création de session de paiement impossible :", error.message);

        try {
            await terminerPaiementCommande({
                referenceInterne: referencePaiement,
                statut: "echoue",
                message: "La session de paiement OPTgateway n'a pas pu être créée. Veuillez recommencer la commande."
            });

            await notificationService.notifierCommande(commandeId, {
            success: false,
            statut: "echoue"
            });
            
        } catch (erreurCloture) {
            console.error("[OPTGATEWAY] Impossible de clôturer la commande après échec du checkout :", erreurCloture.message);
        }

        return res.status(502).json({
            success: false,
            code: "OPTGATEWAY_CHECKOUT_FAILED",
            message: "OPTgateway n'a pas pu créer la session de paiement. La commande n'a pas été transmise à Thor. Veuillez réessayer."
        });
    }
});

app.post(
    "/api/webhooks/optgateway/status",
    verifierOrigineNavigateur,
    exigerAuthentification,
    async (req, res) => {
        const orderReference = String(req.body.orderReference || "").trim();

        if (!/^[0-9a-f-]{36}$/i.test(orderReference)) {
            return res.status(400).json({
                success: false,
                message: "La référence publique de commande est invalide."
            });
        }

        try {
            const [lignes] = await pool.execute(
                `SELECT
                    c.id,
                    c.reference_publique,
                    c.statut AS commande_statut,
                    p.montant_fc,
                    p.statut AS paiement_statut,
                    p.date_confirmation,
                    p.session_id,
                    w.event_id AS webhook_event_id,
                    w.event_type AS webhook_event_type,
                    w.statut AS webhook_statut,
                    w.date_reception AS webhook_date_reception
                 FROM commandes c
                 INNER JOIN paiements_commandes p
                    ON p.commande_id = c.id
                 LEFT JOIN (
                    SELECT reference_interne, MAX(id) AS webhook_id
                    FROM optgateway_webhook_events
                    WHERE reference_interne IS NOT NULL
                    GROUP BY reference_interne
                 ) dernier
                    ON dernier.reference_interne = p.reference_interne
                 LEFT JOIN optgateway_webhook_events w
                    ON w.id = dernier.webhook_id
                 WHERE c.reference_publique = ?
                   AND c.utilisateur_id = ?
                 LIMIT 1`,
                [orderReference, req.utilisateur.id]
            );

            if (lignes.length === 0) {
                return res.status(404).json({
                    success: false,
                    message: "Commande ou paiement introuvable pour ce compte."
                });
            }

            const ligne = lignes[0];
            const statutsPaiement = {
                en_attente: "pending",
                confirme: "paid",
                echoue: "failed",
                annule: "cancelled"
            };

            return res.json({
                success: true,
                order: {
                    id: Number(ligne.id),
                    publicId: ligne.reference_publique,
                    status: STATUTS_API[ligne.commande_statut] || ligne.commande_statut
                },
                payment: {
                    status: statutsPaiement[ligne.paiement_statut] || ligne.paiement_statut,
                    amountFC: Number(ligne.montant_fc),
                    confirmedAt: convertirDateISO(ligne.date_confirmation)
                },
                webhook: {
                    notified: Boolean(ligne.webhook_event_id),
                    eventId: ligne.webhook_event_id || null,
                    eventType: ligne.webhook_event_type || null,
                    processingStatus: ligne.webhook_statut || null,
                    receivedAt: convertirDateISO(ligne.webhook_date_reception)
                }
            });

        } catch (error) {
            console.error("[OPTGATEWAY] Vérification de notification impossible :", error.message);
            return res.status(500).json({
                success: false,
                message: "Impossible de vérifier la notification OPTgateway."
            });
        }
    }
);

// =====================================================
// 9. GET /api/orders
// Historique technique des commandes (sans données USSD).
// =====================================================

app.get("/api/orders", exigerAuthentification, async (req, res) => {
    try {
        const [lignes] = await pool.execute(
            `${REQUETE_COMMANDE}
             WHERE c.utilisateur_id = ?
             ORDER BY c.date_creation DESC
             LIMIT 200`,
            [req.utilisateur.id]
        );

        return res.json({
            success: true,
            count: lignes.length,
            orders: lignes.map(presenterCommande)
        });

    } catch (error) {
        console.error("[MYSQL] GET /api/orders :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de consulter les commandes."
        });
    }
});

// =====================================================
// 10. GET /api/thor/orders
// Thor récupère les tâches en attente et les réserve.
// =====================================================

app.get("/api/thor/orders", exigerThor, async (req, res) => {
    let connexion;

    try {
        connexion = await pool.getConnection();
        await connexion.beginTransaction();

        const [lignes] = await connexion.query(
            `SELECT
                c.id,
                c.telephone_destinataire,
                c.montant_operateur,
                c.code_offre_enregistre,
                r.code AS code_reseau,
                t.code AS code_type
             FROM commandes c
             INNER JOIN taches_thor tt ON tt.commande_id = c.id
             INNER JOIN paiements_commandes pc
                    ON pc.commande_id = c.id
                AND pc.statut = 'confirme'
             INNER JOIN reseaux r ON r.id = c.reseau_id
             INNER JOIN types_offres t ON t.id = c.type_offre_id
             WHERE c.statut = 'en_attente'
               AND tt.statut = 'en_attente'
             ORDER BY c.date_creation ASC
             LIMIT 25
             FOR UPDATE`
        );

        const commandesThor = [];

        for (const ligne of lignes) {
            let ussd;

            try {
                ussd = construireUSSD(
                    ligne.code_reseau,
                    ligne.code_type,
                    ligne.telephone_destinataire,
                    Number(ligne.montant_operateur)
                );
            } catch (error) {
                // Une commande devenue inexécutable est marquée en échec.
                await connexion.execute(
                    `UPDATE commandes
                     SET statut = 'echouee',
                         message_resultat = ?,
                         date_completion = NOW()
                     WHERE id = ?`,
                    [error.message, ligne.id]
                );
                await connexion.execute(
                    `UPDATE taches_thor
                     SET statut = 'echouee',
                         dernier_message = ?,
                         date_execution = NOW()
                     WHERE commande_id = ?`,
                    [error.message, ligne.id]
                );
                await connexion.execute(
                    `INSERT INTO evenements_commandes
                     (commande_id, acteur, ancien_statut, nouveau_statut, message)
                     VALUES (?, 'thor', 'en_attente', 'echouee', ?)`,
                    [ligne.id, error.message]
                );
                continue;
            }

            await connexion.execute(
                `UPDATE commandes
                 SET statut = 'en_cours'
                 WHERE id = ? AND statut = 'en_attente'`,
                [ligne.id]
            );

            await connexion.execute(
                `UPDATE taches_thor
                 SET statut = 'prise_en_charge',
                     nombre_tentatives = nombre_tentatives + 1,
                     date_reception = NOW()
                 WHERE commande_id = ? AND statut = 'en_attente'`,
                [ligne.id]
            );

            await connexion.execute(
                `INSERT INTO evenements_commandes
                 (commande_id, acteur, ancien_statut, nouveau_statut, message)
                 VALUES (?, 'thor', 'en_attente', 'en_cours', ?)`,
                [ligne.id, "Commande prise en charge par Thor."]
            );

            commandesThor.push({
                id: Number(ligne.id),
                phone: ligne.telephone_destinataire,
                amount: Number(ligne.montant_operateur),
                network: ligne.code_reseau,
                offerId: ligne.code_offre_enregistre,
                type: ligne.code_type,
                ussd,
                status: "processing"
            });
        }

        await connexion.commit();

        console.log(`[THOR] ${commandesThor.length} commande(s) transmise(s).`);

        return res.json({
            success: true,
            count: commandesThor.length,
            orders: commandesThor
        });

    } catch (error) {
        if (connexion) await connexion.rollback();
        console.error("[THOR] GET /api/thor/orders :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de récupérer les commandes pour Thor."
        });

    } finally {
        if (connexion) connexion.release();
    }
});

// =====================================================
// 11. POST /api/thor/result
// Enregistrer le résultat renvoyé par Thor.
// =====================================================

app.post("/api/thor/result", exigerThor, async (req, res) => {
    const { orderId, success, message } = req.body;

    if (!orderId || !Number.isInteger(Number(orderId))) {
        return res.status(400).json({
            success: false,
            message: "orderId obligatoire et doit être numérique."
        });
    }

    if (typeof success !== "boolean") {
        return res.status(400).json({
            success: false,
            message: "Le résultat success doit être un booléen."
        });
    }

    let connexion;

    try {
        connexion = await pool.getConnection();
        await connexion.beginTransaction();

        const [commandes] = await connexion.execute(
            `SELECT id, statut
             FROM commandes
             WHERE id = ?
             FOR UPDATE`,
            [Number(orderId)]
        );

        if (commandes.length === 0) {
            await connexion.rollback();
            return res.status(404).json({
                success: false,
                message: "Commande introuvable."
            });
        }

        const commande = commandes[0];

        // Rendre le retour Thor idempotent : un résultat final déjà reçu
        // ne doit pas être remplacé par un second envoi tardif.
        if (["terminee", "echouee"].includes(commande.statut)) {
            await connexion.commit();
            return res.json({
                success: true,
                message: "Cette commande possède déjà un résultat final.",
                orderId: Number(orderId),
                status: STATUTS_API[commande.statut]
            });
        }

        const nouveauStatut = success ? "terminee" : "echouee";
        const messageResultat = String(message || "").slice(0, 5000) || null;

        await connexion.execute(
            `UPDATE commandes
             SET statut = ?,
                 message_resultat = ?,
                 date_completion = NOW()
             WHERE id = ?`,
            [nouveauStatut, messageResultat, Number(orderId)]
        );

        await connexion.execute(
            `UPDATE taches_thor
             SET statut = ?,
                 dernier_message = ?,
                 date_execution = NOW()
             WHERE commande_id = ?`,
            [nouveauStatut, messageResultat, Number(orderId)]
        );

        await connexion.execute(
            `INSERT INTO evenements_commandes
             (commande_id, acteur, ancien_statut, nouveau_statut, message)
             VALUES (?, 'thor', ?, ?, ?)`,
            [
                Number(orderId),
                commande.statut,
                nouveauStatut,
                messageResultat || (success ? "Recharge réussie." : "Recharge échouée.")
            ]
        );

        await connexion.commit();

        console.log(
            `[THOR] Commande #${orderId} : ${success ? "SUCCÈS" : "ÉCHEC"}.`
        );

        return res.json({
            success: true,
            message: "Résultat Thor enregistré.",
            orderId: Number(orderId),
            status: STATUTS_API[nouveauStatut]
        });

    } catch (error) {
        if (connexion) await connexion.rollback();
        console.error("[THOR] POST /api/thor/result :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible d'enregistrer le résultat Thor."
        });

    } finally {
        if (connexion) connexion.release();
    }
});

// =====================================================
// 12. GET /api/orders/:id
// Consulter une commande précise.
// =====================================================

app.get("/api/orders/:id", exigerAuthentification, async (req, res) => {
    const id = Number(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({
            success: false,
            message: "Identifiant de commande invalide."
        });
    }

    try {
        const [lignes] = await pool.execute(
            `${REQUETE_COMMANDE} WHERE c.id = ? AND c.utilisateur_id = ? LIMIT 1`,
            [id, req.utilisateur.id]
        );

        if (lignes.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Commande introuvable."
            });
        }

        return res.json({
            success: true,
            order: presenterCommande(lignes[0])
        });

    } catch (error) {
        console.error("[MYSQL] GET /api/orders/:id :", error.message);
        return res.status(500).json({
            success: false,
            message: "Impossible de consulter cette commande."
        });
    }
});

// =====================================================
// 13. ROUTE DE TEST DU SERVEUR ET DE MYSQL
// =====================================================

app.get("/api/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");

        // Vérifie précisément les droits SELECT et l'existence de la table utilisée
        // par le webhook, sans lire ni exposer les données des notifications.
        await pool.query("SELECT id FROM optgateway_webhook_events LIMIT 0");

        return res.json({
            success: true,
            service: "CLIC Backend API",
            status: "online",
            database: "connected",
            webhookQueue: "available"
        });
    } catch (error) {
        console.error("[HEALTH] Vérification MySQL / file webhook impossible :", {
            code: error.code || "UNKNOWN",
            errno: error.errno || null,
            sqlState: error.sqlState || null,
            message: error.message
        });

        return res.status(503).json({
            success: false,
            service: "CLIC Backend API",
            status: "online",
            database: "unavailable_or_schema_error",
            webhookQueue: "unavailable",
            errorCode: error.code || "DB_ERROR"
        });
    }
});

// =====================================================
// 14. INITIALISATION SQL ET DÉMARRAGE
// =====================================================

async function initialiserTablePreferences() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS preferences_utilisateurs (
            utilisateur_id BIGINT UNSIGNED NOT NULL,
            notifications_confirmation BOOLEAN NOT NULL DEFAULT TRUE,
            notifications_echecs BOOLEAN NOT NULL DEFAULT TRUE,
            notifications_commerciales BOOLEAN NOT NULL DEFAULT FALSE,
            date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (utilisateur_id),
            CONSTRAINT fk_preferences_utilisateurs_utilisateur
                FOREIGN KEY (utilisateur_id)
                REFERENCES utilisateurs (id)
                ON UPDATE CASCADE
                ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);

    console.log("[MYSQL] Table preferences_utilisateurs vérifiée.");
}

function afficherRoutesDemarrage() {
    console.log("\n=========================================");
    console.log(" CLIC BACKEND API");
    console.log("=========================================");
    console.log("GET  /api/auth/google/config");
    console.log("GET  /api/auth/google/nonce");
    console.log("POST /api/auth/google");
    console.log("GET  /api/auth/me");
    console.log("POST /api/auth/logout");
    console.log("PATCH /api/profile");
    console.log("GET/POST /api/beneficiaries");
    console.log("PUT/DELETE /api/beneficiaries/:id");
    console.log("GET/PATCH /api/preferences");
    console.log("GET /api/auth/sessions");
    console.log("DELETE /api/auth/sessions/:id");
    console.log("GET  /api/offers");
    console.log("POST /api/orders (session requise)");
    console.log("GET  /api/orders");
    console.log("GET  /api/thor/orders");
    console.log("POST /api/thor/result");
    console.log("GET  /api/orders/:id");
    console.log("GET  /webhooks/optgateway (vérification de routage)");
    console.log("POST /webhooks/optgateway (signature vérifiée, file durable, réponse 200 rapide)");
    console.log("GET  /api/health");
    console.log("POST /api/webhooks/optgateway/status (session CLIC requise)");
    console.log("=========================================\n");
}

// =====================================================
// ERREURS EXPRESS — notamment erreurs de lecture du corps HTTP brut
// =====================================================

app.use((error, req, res, next) => {
    if (res.headersSent) {
        return next(error);
    }

    const statutDemande = Number(error.status || error.statusCode || 500);
    const statut = Number.isInteger(statutDemande) && statutDemande >= 400 && statutDemande < 500
        ? statutDemande
        : 500;

    console.error("[EXPRESS] Erreur middleware :", {
        path: req.path,
        method: req.method,
        status: statut,
        code: error.code || error.type || "UNKNOWN",
        message: error.message || "Erreur inconnue"
    });

    if (req.path === "/webhooks/optgateway") {
        return res.status(statut).json({
            success: false,
            code: statut === 413 ? "WEBHOOK_BODY_TOO_LARGE" : "WEBHOOK_REQUEST_INVALID",
            message: statut === 413
                ? "Le corps du webhook dépasse la taille autorisée."
                : "La requête webhook ne peut pas être lue."
        });
    }

    return res.status(statut).json({
        success: false,
        message: statut === 500
            ? "Erreur interne du serveur."
            : "Requête invalide."
    });
});

if (EST_VERCEL) {
    // Vercel détecte server.js et exécute l'application Express comme
    // une fonction HTTP. Ne pas ouvrir un listener persistant ici.
    module.exports = app;
    console.log("[VERCEL] Application Express exportée comme fonction HTTP.");
} else {
    // En développement local, on conserve le serveur HTTP classique.
    initialiserApplication()
        .then(() => {
            app.listen(PORT, () => {
                console.log(`[LOCAL] Serveur CLIC disponible sur http://localhost:${PORT}`);
                afficherRoutesDemarrage();
            });
        })
        .catch(async error => {
            console.error(
                "[DÉMARRAGE] Impossible de démarrer CLIC :",
                error.message
            );
            await mysqlPool.end().catch(() => {});
            process.exitCode = 1;
        });
}
