-- Table des préférences de chaque utilisateur CLIC.
-- Le backend fourni la crée aussi automatiquement au démarrage.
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
