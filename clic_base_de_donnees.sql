-- ============================================================
-- BASE DE DONNEES CLIC
-- 
-- ============================================================

CREATE DATABASE IF NOT EXISTS clic
    CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;

USE clic;

-- ============================================================
-- 1. UTILISATEURS
-- ============================================================

CREATE TABLE IF NOT EXISTS utilisateurs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    prenom VARCHAR(100) NULL,
    nom VARCHAR(100) NULL,
    nom_affiche VARCHAR(200) NULL,
    adresse_email VARCHAR(255) NULL,
    date_verification_email DATETIME NULL,
    telephone VARCHAR(20) NULL,
    date_verification_telephone DATETIME NULL,
    url_photo_profil TEXT NULL,
    statut ENUM('actif', 'suspendu', 'supprime') NOT NULL DEFAULT 'actif',
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
    derniere_connexion DATETIME NULL,

    PRIMARY KEY (id),
    UNIQUE KEY uq_utilisateurs_adresse_email (adresse_email),
    KEY idx_utilisateurs_telephone (telephone),
    KEY idx_utilisateurs_statut (statut)
) ENGINE=InnoDB;

-- ============================================================
-- 2. IDENTITES D'AUTHENTIFICATION (GOOGLE, ET AUTRES PLUS TARD)
-- ============================================================

CREATE TABLE IF NOT EXISTS identites_authentification (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    utilisateur_id BIGINT UNSIGNED NOT NULL,
    fournisseur VARCHAR(30) NOT NULL,
    identifiant_fournisseur VARCHAR(255) NOT NULL,
    adresse_email_fournisseur VARCHAR(255) NULL,
    email_fournisseur_verifie BOOLEAN NOT NULL DEFAULT FALSE,
    nom_fournisseur VARCHAR(200) NULL,
    url_photo_fournisseur TEXT NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    derniere_connexion DATETIME NULL,

    PRIMARY KEY (id),
    UNIQUE KEY uq_identite_fournisseur (fournisseur, identifiant_fournisseur),
    KEY idx_identites_utilisateur (utilisateur_id),

    CONSTRAINT fk_identites_utilisateur
        FOREIGN KEY (utilisateur_id)
        REFERENCES utilisateurs (id)
        ON UPDATE CASCADE
        ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================
-- 3. SESSIONS DES UTILISATEURS
-- empreinte_jeton : empreinte SHA-256 hexadecimale (64 caracteres)
-- ============================================================

CREATE TABLE IF NOT EXISTS sessions_utilisateurs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    utilisateur_id BIGINT UNSIGNED NOT NULL,
    empreinte_jeton CHAR(64) NOT NULL,
    date_expiration DATETIME NOT NULL,
    date_revocation DATETIME NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    agent_utilisateur TEXT NULL,

    PRIMARY KEY (id),
    UNIQUE KEY uq_sessions_empreinte_jeton (empreinte_jeton),
    KEY idx_sessions_utilisateur (utilisateur_id),
    KEY idx_sessions_expiration (date_expiration),

    CONSTRAINT fk_sessions_utilisateur
        FOREIGN KEY (utilisateur_id)
        REFERENCES utilisateurs (id)
        ON UPDATE CASCADE
        ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================
-- 4. RESEAUX TELEPHONIQUES
-- Les codes restent : vodacom, airtel, orange, africell.
-- ============================================================

CREATE TABLE IF NOT EXISTS reseaux (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    code VARCHAR(30) NOT NULL,
    nom VARCHAR(100) NOT NULL,
    actif BOOLEAN NOT NULL DEFAULT TRUE,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_reseaux_code (code)
) ENGINE=InnoDB;

-- ============================================================
-- 5. TYPES D'OFFRES
-- Les codes restent : credit, internet, minutes, sms.
-- ============================================================

CREATE TABLE IF NOT EXISTS types_offres (
    id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    code VARCHAR(30) NOT NULL,
    nom VARCHAR(100) NOT NULL,
    actif BOOLEAN NOT NULL DEFAULT TRUE,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_types_offres_code (code)
) ENGINE=InnoDB;

-- ============================================================
-- 6. OFFRES
-- Le code d'une offre est unique pour un reseau et un type donne.
-- ============================================================

CREATE TABLE IF NOT EXISTS offres (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    code VARCHAR(100) NOT NULL,
    reseau_id INT UNSIGNED NOT NULL,
    type_offre_id INT UNSIGNED NOT NULL,
    nom VARCHAR(150) NOT NULL,
    montant_operateur DECIMAL(14,2) NOT NULL,
    libelle_unite VARCHAR(30) NOT NULL,
    prix_vente_fc BIGINT UNSIGNED NOT NULL,
    validite VARCHAR(100) NULL,
    actif BOOLEAN NOT NULL DEFAULT TRUE,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_offres_reseau_type_code (reseau_id, type_offre_id, code),
    KEY idx_offres_reseau_type_actif (reseau_id, type_offre_id, actif),

    CONSTRAINT fk_offres_reseau
        FOREIGN KEY (reseau_id)
        REFERENCES reseaux (id)
        ON UPDATE CASCADE
        ON DELETE RESTRICT,

    CONSTRAINT fk_offres_type
        FOREIGN KEY (type_offre_id)
        REFERENCES types_offres (id)
        ON UPDATE CASCADE
        ON DELETE RESTRICT,

    CONSTRAINT chk_offres_montant_operateur
        CHECK (montant_operateur >= 0),

    CONSTRAINT chk_offres_prix_vente
        CHECK (prix_vente_fc >= 0)
) ENGINE=InnoDB;

-- ============================================================
-- 7. BENEFICIAIRES
-- Un utilisateur ne peut pas enregistrer deux fois le meme numero.
-- La logique applicative doit maintenir un seul favori par utilisateur.
-- ============================================================

CREATE TABLE IF NOT EXISTS beneficiaires (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    utilisateur_id BIGINT UNSIGNED NOT NULL,
    nom VARCHAR(150) NOT NULL,
    telephone VARCHAR(20) NOT NULL,
    est_favori BOOLEAN NOT NULL DEFAULT FALSE,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_beneficiaire_utilisateur_telephone (utilisateur_id, telephone),
    KEY idx_beneficiaires_utilisateur_favori (utilisateur_id, est_favori),

    CONSTRAINT fk_beneficiaires_utilisateur
        FOREIGN KEY (utilisateur_id)
        REFERENCES utilisateurs (id)
        ON UPDATE CASCADE
        ON DELETE CASCADE
) ENGINE=InnoDB;

-- ============================================================
-- 8. COMMANDES
-- Les statuts sont stockes en francais :
-- en_attente, en_cours, terminee, echouee.
-- ============================================================

CREATE TABLE IF NOT EXISTS commandes (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    reference_publique CHAR(36) NOT NULL,
    utilisateur_id BIGINT UNSIGNED NOT NULL,
    beneficiaire_id BIGINT UNSIGNED NULL,
    telephone_destinataire VARCHAR(20) NOT NULL,
    reseau_id INT UNSIGNED NOT NULL,
    offre_id BIGINT UNSIGNED NOT NULL,
    code_offre_enregistre VARCHAR(100) NOT NULL,
    type_offre_id INT UNSIGNED NOT NULL,
    montant_operateur DECIMAL(14,2) NOT NULL,
    prix_vente_fc BIGINT UNSIGNED NOT NULL,
    statut ENUM('en_attente', 'en_cours', 'terminee', 'echouee')
        NOT NULL DEFAULT 'en_attente',
    message_resultat TEXT NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,
    date_completion DATETIME NULL,

    PRIMARY KEY (id),
    UNIQUE KEY uq_commandes_reference_publique (reference_publique),
    KEY idx_commandes_utilisateur_date (utilisateur_id, date_creation),
    KEY idx_commandes_statut_date (statut, date_creation),
    KEY idx_commandes_reseau_date (reseau_id, date_creation),
    KEY idx_commandes_beneficiaire (beneficiaire_id),

    CONSTRAINT fk_commandes_utilisateur
        FOREIGN KEY (utilisateur_id)
        REFERENCES utilisateurs (id)
        ON UPDATE CASCADE
        ON DELETE RESTRICT,

    CONSTRAINT fk_commandes_beneficiaire
        FOREIGN KEY (beneficiaire_id)
        REFERENCES beneficiaires (id)
        ON UPDATE CASCADE
        ON DELETE SET NULL,

    CONSTRAINT fk_commandes_reseau
        FOREIGN KEY (reseau_id)
        REFERENCES reseaux (id)
        ON UPDATE CASCADE
        ON DELETE RESTRICT,

    CONSTRAINT fk_commandes_offre
        FOREIGN KEY (offre_id)
        REFERENCES offres (id)
        ON UPDATE CASCADE
        ON DELETE RESTRICT,

    CONSTRAINT fk_commandes_type_offre
        FOREIGN KEY (type_offre_id)
        REFERENCES types_offres (id)
        ON UPDATE CASCADE
        ON DELETE RESTRICT,

    CONSTRAINT chk_commandes_montant_operateur
        CHECK (montant_operateur >= 0),

    CONSTRAINT chk_commandes_prix_vente
        CHECK (prix_vente_fc >= 0)
) ENGINE=InnoDB;

-- ============================================================
-- 9. TACHES THOR
-- Une tache principale par commande ; les nouvelles tentatives
-- sont comptabilisees dans nombre_tentatives.
-- ============================================================

CREATE TABLE IF NOT EXISTS taches_thor (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    commande_id BIGINT UNSIGNED NOT NULL,
    statut ENUM('en_attente', 'prise_en_charge', 'terminee', 'echouee')
        NOT NULL DEFAULT 'en_attente',
    nombre_tentatives INT UNSIGNED NOT NULL DEFAULT 0,
    date_reception DATETIME NULL,
    date_execution DATETIME NULL,
    dernier_message TEXT NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    date_mise_a_jour DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    UNIQUE KEY uq_taches_thor_commande (commande_id),
    KEY idx_taches_thor_statut_date (statut, date_creation),

    CONSTRAINT fk_taches_thor_commande
        FOREIGN KEY (commande_id)
        REFERENCES commandes (id)
        ON UPDATE CASCADE
        ON DELETE RESTRICT
) ENGINE=InnoDB;

-- ============================================================
-- 10. EVENEMENTS DES COMMANDES
-- Historique des changements et des messages de traitement.
-- ============================================================

CREATE TABLE IF NOT EXISTS evenements_commandes (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    commande_id BIGINT UNSIGNED NOT NULL,
    acteur ENUM('api', 'thor', 'administrateur') NOT NULL,
    ancien_statut VARCHAR(20) NULL,
    nouveau_statut VARCHAR(20) NULL,
    message TEXT NULL,
    date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    PRIMARY KEY (id),
    KEY idx_evenements_commande_date (commande_id, date_creation),

    CONSTRAINT fk_evenements_commande
        FOREIGN KEY (commande_id)
        REFERENCES commandes (id)
        ON UPDATE CASCADE
        ON DELETE RESTRICT
) ENGINE=InnoDB;

-- ============================================================
-- DONNEES INITIALES : RESEAUX
-- ============================================================

INSERT INTO reseaux (code, nom)
VALUES
    ('vodacom', 'Vodacom'),
    ('airtel', 'Airtel'),
    ('orange', 'Orange'),
    ('africell', 'Africell')
ON DUPLICATE KEY UPDATE nom = VALUES(nom);

-- ============================================================
-- DONNEES INITIALES : TYPES D'OFFRES
-- ============================================================

INSERT INTO types_offres (code, nom)
VALUES
    ('credit', 'Crédit'),
    ('internet', 'Internet'),
    ('minutes', 'Minutes'),
    ('sms', 'SMS')
ON DUPLICATE KEY UPDATE nom = VALUES(nom);

-- ============================================================
-- FIN DU SCRIPT
-- ============================================================
