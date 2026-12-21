-- CLIC : structure du module d'abonnements.
-- Le module abonnements.js crée aussi ces tables et les colonnes de commandes
-- automatiquement au démarrage. Ce script est fourni pour inspection / migration manuelle.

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

