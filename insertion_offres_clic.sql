USE clic;

START TRANSACTION;

INSERT INTO offres (
    code,
    reseau_id,
    type_offre_id,
    nom,
    montant_operateur,
    libelle_unite,
    prix_vente_fc,
    validite,
    actif
)
SELECT
    donnees.code,
    reseaux.id,
    types_offres.id,
    donnees.nom,
    donnees.montant_operateur,
    donnees.libelle_unite,
    donnees.prix_vente_fc,
    donnees.validite,
    TRUE
FROM (
    -- VODACOM — INTERNET
    SELECT
        'v_i_1' AS code,
        'vodacom' AS code_reseau,
        'internet' AS code_type,
        '200 MB' AS nom,
        30.00 AS montant_operateur,
        'unités' AS libelle_unite,
        1000 AS prix_vente_fc,
        '72h' AS validite

    UNION ALL SELECT
        'v_i_2', 'vodacom', 'internet', '2.5 GB',
        120.00, 'unités', 2000, '48h'

    -- VODACOM — CRÉDIT
    UNION ALL SELECT
        'v_c_1', 'vodacom', 'credit', 'Crédit 15 u',
        15.00, 'unités', 500, 'Standard'

    -- AIRTEL — INTERNET
    UNION ALL SELECT
        'a_i_1', 'airtel', 'internet', '1.2 GB',
        1000.00, 'unités', 1000, '24h'

    UNION ALL SELECT
        'a_i_2', 'airtel', 'internet', '3 GB',
        2000.00, 'unités', 2000, '7 Jours'

    -- AIRTEL — CRÉDIT
    UNION ALL SELECT
        'a_c_1', 'airtel', 'credit', 'Crédit',
        1000.00, 'unités', 1000, 'Standard'

    -- ORANGE — INTERNET
    UNION ALL SELECT
        'o_i_1', 'orange', 'internet', '1 GB',
        1000.00, 'unités', 1000, '3 Jours'

    UNION ALL SELECT
        'o_i_2', 'orange', 'internet', '4 GB',
        3000.00, 'unités', 3000, '7 Jours'

    -- ORANGE — CRÉDIT
    UNION ALL SELECT
        'o_c_1', 'orange', 'credit', 'Crédit',
        1000.00, 'unités', 1000, 'Standard'

    -- AFRICELL — INTERNET
    UNION ALL SELECT
        'af_i_1', 'africell', 'internet', '2 GB',
        1000.00, 'unités', 1000, '24h'

    UNION ALL SELECT
        'af_i_2', 'africell', 'internet', '5 GB',
        2000.00, 'unités', 2000, '7 Jours'

    -- AFRICELL — CRÉDIT
    UNION ALL SELECT
        'af_c_1', 'africell', 'credit', 'Crédit',
        1000.00, 'unités', 1000, 'Standard'
) AS donnees
INNER JOIN reseaux
    ON reseaux.code = donnees.code_reseau
INNER JOIN types_offres
    ON types_offres.code = donnees.code_type

-- Évite les doublons si le script est exécuté une seconde fois.
-- La contrainte UNIQUE (reseau_id, type_offre_id, code) est utilisée.
ON DUPLICATE KEY UPDATE
    code = VALUES(code);

COMMIT;

-- ============================================================
-- VÉRIFICATION : afficher les 12 offres par réseau et catégorie
-- ============================================================

SELECT
    offres.id,
    offres.code,
    reseaux.nom AS reseau,
    types_offres.nom AS type_offre,
    offres.nom AS offre,
    offres.montant_operateur,
    offres.libelle_unite,
    offres.prix_vente_fc,
    offres.validite,
    offres.actif
FROM offres
INNER JOIN reseaux
    ON reseaux.id = offres.reseau_id
INNER JOIN types_offres
    ON types_offres.id = offres.type_offre_id
WHERE offres.code IN (
    'v_i_1', 'v_i_2', 'v_c_1',
    'a_i_1', 'a_i_2', 'a_c_1',
    'o_i_1', 'o_i_2', 'o_c_1',
    'af_i_1', 'af_i_2', 'af_c_1'
)
ORDER BY reseaux.id, types_offres.id, offres.id;
