(() => {
    "use strict";

    const API_BASE_URL = window.CLIC_API_BASE_URL || "http://localhost:3000";

    const currentBox = document.getElementById("subscription-current");
    const plansBox = document.getElementById("subscription-plans");
    const feedbackBox = document.getElementById("subscription-feedback");
    const historyBox = document.getElementById("subscription-history");
    const offersGrid = document.getElementById("offers-grid");
    const purchasePolicyBox = document.getElementById("purchase-policy-feedback");
    const submitButton = document.getElementById("submit-btn");

    let etatAbonnement = { active: null, pending: null, history: [] };
    let offresDisponibles = [];
    let offreSelectionnee = null;
    let verificationAchatEnCours = false;
    let versionVerificationAchat = 0;

    function creerElement(tag, className, content) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (content !== undefined && content !== null) {
            element.textContent = String(content);
        }
        return element;
    }

    function afficherFeedback(message, type = "info") {
        if (!feedbackBox) return;
        feedbackBox.textContent = message;
        feedbackBox.className = `subscription-feedback is-${type}`;
        feedbackBox.hidden = !message;
    }

    async function apiJSON(path, options = {}) {
        const response = await fetch(`${API_BASE_URL}${path}`, {
            credentials: "include",
            ...options,
            headers: {
                Accept: "application/json",
                ...(options.body ? { "Content-Type": "application/json" } : {}),
                ...(options.headers || {})
            }
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.success !== true) {
            const error = new Error(data.message || `La requête a échoué (HTTP ${response.status}).`);
            error.status = response.status;
            error.code = data.code || null;
            throw error;
        }
        return data;
    }

    function formaterDate(value) {
        if (!value) return "Date indisponible";
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "Date indisponible";
        return new Intl.DateTimeFormat("fr-FR", {
            dateStyle: "long",
            timeStyle: "short"
        }).format(date);
    }

    function formaterPrix(value) {
        return `${new Intl.NumberFormat("fr-FR").format(Number(value) || 0)} FC`;
    }

    function renderCurrentSubscription() {
        if (!currentBox) return;
        currentBox.replaceChildren();

        const { active, pending } = etatAbonnement;

        if (active) {
            const title = creerElement("strong", "subscription-current-title", `Formule ${active.formuleNom} active`);
            const details = creerElement(
                "p",
                "subscription-current-copy",
                `Valide du ${formaterDate(active.dateDebut)} au ${formaterDate(active.dateFin)}.`
            );
            const note = creerElement(
                "p",
                "subscription-current-note",
                "Les achats multiples sont autorisés pendant cette période, sous réserve de la disponibilité de l'offre et du réseau."
            );
            currentBox.append(title, details, note);
            return;
        }

        if (pending) {
            const title = creerElement("strong", "subscription-current-title", `Demande ${pending.formuleNom} en attente de paiement`);
            const details = creerElement(
                "p",
                "subscription-current-copy",
                `Montant : ${formaterPrix(pending.montantFC)}. Référence CLIC : ${pending.reference}.`
            );
            const note = creerElement(
                "p",
                "subscription-current-note",
                "Votre demande est enregistrée. L'abonnement reste inactif jusqu'à la confirmation du paiement par OPTgateway. Sa durée commence uniquement après cette confirmation."
            );
            const cancelButton = creerElement("button", "subscription-cancel-btn", "Annuler cette demande");
            cancelButton.type = "button";
            cancelButton.dataset.subscriptionCancel = String(pending.id);
            currentBox.append(title, details, note, cancelButton);
            return;
        }

        currentBox.appendChild(
            creerElement("p", "subscription-current-empty", "Aucun abonnement actif. Vous pouvez utiliser la vente unique ou choisir une formule ci-dessous.")
        );
    }

    function renderPlans(plans) {
        if (!plansBox) return;
        plansBox.replaceChildren();

        const bloque = Boolean(etatAbonnement.active || etatAbonnement.pending);

        plans.forEach(plan => {
            const card = creerElement("article", "subscription-plan-card");
            const heading = creerElement("div", "subscription-plan-heading");
            heading.append(
                creerElement("h4", "subscription-plan-name", plan.nom),
                creerElement("span", "subscription-plan-duration", `${plan.dureeJours} jours`)
            );

            const price = creerElement("p", "subscription-plan-price", formaterPrix(plan.prixFC));
            const description = creerElement("p", "subscription-plan-description", plan.description);
            const button = creerElement("button", "subscription-plan-action", bloque ? "Indisponible" : "Choisir cette formule");
            button.type = "button";
            button.dataset.subscriptionPlan = plan.code;
            button.disabled = bloque;

            card.append(heading, price, description, button);
            plansBox.appendChild(card);
        });
    }

    function renderSubscriptionHistory() {
        if (!historyBox) return;
        historyBox.replaceChildren();

        const anciens = etatAbonnement.history.filter(item =>
            item.statut !== "actif" && item.statut !== "en_attente_paiement"
        );

        if (anciens.length === 0) {
            historyBox.appendChild(creerElement("p", "subscription-history-empty", "Aucun ancien abonnement."));
            return;
        }

        anciens.forEach(item => {
            const row = creerElement("div", "subscription-history-row");
            const title = creerElement("strong", "subscription-history-name", `${item.formuleNom} — ${formaterPrix(item.montantFC)}`);
            const detail = creerElement(
                "span",
                "subscription-history-detail",
                `${item.statut.replaceAll("_", " ")} · demande du ${formaterDate(item.dateCreation)}`
            );
            row.append(title, detail);
            historyBox.appendChild(row);
        });
    }

    async function actualiserAbonnements({ afficherMessage = false } = {}) {
        if (!plansBox || !currentBox) return;

        try {
            const [plansData, statusData] = await Promise.all([
                apiJSON("/api/subscriptions/plans"),
                apiJSON("/api/subscriptions")
            ]);

            etatAbonnement = {
                active: statusData.active || null,
                pending: statusData.pending || null,
                history: Array.isArray(statusData.history) ? statusData.history : []
            };

            renderCurrentSubscription();
            renderPlans(Array.isArray(plansData.plans) ? plansData.plans : []);
            renderSubscriptionHistory();

            if (afficherMessage) {
                afficherFeedback(
                    "État de votre abonnement actualisé.",
                    "success"
                );
            }
        } catch (error) {
            console.error("[CLIC ABONNEMENTS] Chargement impossible :", error);
            afficherFeedback(error.message || "Impossible de charger les abonnements.", "error");
            if (plansBox) {
                plansBox.replaceChildren(
                    creerElement("p", "subscription-unavailable", "Les formules ne peuvent pas être chargées pour le moment. Réessayez après vérification de votre connexion.")
                );
            }
        }
    }

    async function demanderSouscription(codeFormule, button) {
        if (etatAbonnement.active || etatAbonnement.pending) return;
        if (button) button.disabled = true;

        afficherFeedback("Enregistrement de votre demande…", "info");

        try {
            const data = await apiJSON("/api/subscriptions", {
                method: "POST",
                body: JSON.stringify({ planCode: codeFormule })
            });

            const urlPaiement = String(data.payment?.checkoutUrl || "").trim();
            if (!urlPaiement) {
                throw new Error("La session OPTgateway a été créée, mais son URL de paiement est absente.");
            }

            afficherFeedback(data.message, "info");
            // La page de paiement OPTgateway prend en charge le choix du moyen
            // et le parcours client. L'abonnement ne sera activé qu'au webhook.
            window.location.assign(urlPaiement);
            return;
        } catch (error) {
            await actualiserAbonnements();
            afficherFeedback(error.message || "La demande de souscription n'a pas pu être enregistrée.", "error");
        } finally {
            if (button) button.disabled = Boolean(etatAbonnement.active || etatAbonnement.pending);
        }
    }

    async function annulerSouscription(id, button) {
        if (!window.confirm("Annuler cette demande de souscription en attente ?")) return;
        if (button) button.disabled = true;

        try {
            const data = await apiJSON(`/api/subscriptions/${encodeURIComponent(id)}/cancel`, {
                method: "POST",
                body: JSON.stringify({})
            });
            await actualiserAbonnements();
            afficherFeedback(data.message, "success");
        } catch (error) {
            afficherFeedback(error.message || "Impossible d'annuler cette demande.", "error");
            if (button) button.disabled = false;
        }
    }

    function afficherPolitique(message, type = "info") {
        if (!purchasePolicyBox) return;
        purchasePolicyBox.textContent = message;
        purchasePolicyBox.className = `purchase-policy is-${type}`;
        purchasePolicyBox.hidden = !message;
    }

    async function actualiserPolitiqueAchat() {
        if (!offreSelectionnee || !purchasePolicyBox || !submitButton) return;

        const versionCourante = ++versionVerificationAchat;
        const codeOffreVerifie = offreSelectionnee;
        verificationAchatEnCours = true;
        submitButton.disabled = true;
        afficherPolitique("Vérification de votre droit d'achat…", "info");

        try {
            const data = await apiJSON(
                `/api/purchases/eligibility?offerId=${encodeURIComponent(codeOffreVerifie)}`
            );

            // Ignorer une réponse tardive si l'utilisateur a sélectionné une autre offre.
            if (versionCourante !== versionVerificationAchat || codeOffreVerifie !== offreSelectionnee) return;

            verificationAchatEnCours = false;
            submitButton.disabled = !data.allowed;

            if (data.modeAchat === "abonnement" && data.subscription) {
                afficherPolitique(
                    `${data.message} Formule ${data.subscription.formuleNom}, valide jusqu'au ${formaterDate(data.subscription.dateFin)}.`,
                    "success"
                );
            } else if (data.allowed) {
                afficherPolitique(
                    "Vente unique : vous pouvez acheter cette offre une fois aujourd'hui. La limite est réinitialisée à minuit, heure de Kinshasa.",
                    "info"
                );
            } else {
                afficherPolitique(
                    `${data.message} Pour acheter à nouveau cette même offre aujourd'hui, une formule PEPELE ou SELEKELE doit être activée après paiement confirmé.`,
                    "error"
                );
            }
        } catch (error) {
            if (versionCourante !== versionVerificationAchat || codeOffreVerifie !== offreSelectionnee) return;
            verificationAchatEnCours = false;
            submitButton.disabled = true;
            afficherPolitique(
                `${error.message} Le rechargement est bloqué tant que la vérification des droits d'achat n'a pas abouti.`,
                "error"
            );
        }
    }

    function gererSelectionOffre(event) {
        const card = event.target.closest(".offer-card[data-id]");
        if (!card || !offersGrid?.contains(card)) return;

        offreSelectionnee = card.dataset.id || null;
        actualiserPolitiqueAchat();
    }

    function reinitialiserPolitique() {
        offreSelectionnee = null;
        verificationAchatEnCours = false;
        versionVerificationAchat += 1;
        if (purchasePolicyBox) {
            purchasePolicyBox.hidden = true;
            purchasePolicyBox.textContent = "";
        }
        if (submitButton) submitButton.disabled = false;
    }

    plansBox?.addEventListener("click", event => {
        const button = event.target.closest("button[data-subscription-plan]");
        if (!button) return;
        demanderSouscription(button.dataset.subscriptionPlan, button);
    });

    currentBox?.addEventListener("click", event => {
        const button = event.target.closest("button[data-subscription-cancel]");
        if (!button) return;
        annulerSouscription(button.dataset.subscriptionCancel, button);
    });

    offersGrid?.addEventListener("click", gererSelectionOffre);
    document.querySelectorAll(".network-btn, .type-btn").forEach(button => {
        button.addEventListener("click", reinitialiserPolitique);
    });

    document.addEventListener("clic:profile-updated", () => {
        // Aucun effet sur l'abonnement ; l'événement confirme seulement que la session reste active.
        actualiserAbonnements();
    });

    document.addEventListener("DOMContentLoaded", () => {
        actualiserAbonnements();
    });

    // Les contrôles sont également exposés pour une actualisation après une future intégration de paiement.
    window.CLIC_ABONNEMENTS = Object.freeze({
        actualiser: actualiserAbonnements,
        actualiserPolitiqueAchat
    });
})();
