# Spec Mold: Larkspur Pantry (`larkspur-pantry-01a29017` v1.0.0)

- **Run ID:** `01a29017-a582-770e-8b54-43843756384e`
- **Order ID:** `larkspur-order-1`
- **Money Unit:** `cents`
- **Approval Channel:** `#office-orders`
- **Approval Threshold (minor units):** `none`
- **Reply Signature:** `The Larkspur Pantry team`

## Business Rules (Spec-as-Source)

### R1: Customer communication style
- **Rule:** Sign replies 'The Larkspur Pantry team' and keep them short and warm.
- **Deterministic Logic:** reply_signature == 'The Larkspur Pantry team' and reply_length == 'short' and reply_tone == 'warm'
- **Source Citation:** roisin (customer-care-lead) Q: Ticket reply count

### R2: Merge duplicate tickets
- **Rule:** If a customer complains twice about the same box, merge the second ticket into the first and act only once.
- **Deterministic Logic:** ticket_duplicate_count > 1
- **Source Citation:** roisin (customer-care-lead) Q: Duplicate ticket handling

### R3: Allergen handling
- **Rule:** Customers must declare allergens in their account; meals containing declared allergens will not be packed.
- **Deterministic Logic:** customer_allergens is not empty
- **Source Citation:** policy_pages[allergens]

### R4: Refund for missing items
- **Rule:** Missing items are refunded to the customer's card at the meal's price.
- **Deterministic Logic:** item_status == 'missing'
- **Source Citation:** aoife (accounts) Q: Refund process details

### R5: Credit for spoiled items
- **Rule:** Spoiled items receive store credit for the meal's price, but only if a photo is provided. If no photo, request one and do not issue credit.
- **Deterministic Logic:** item_status == 'spoiled' and photo_provided == true
- **Source Citation:** aoife (accounts) Q: Refund process details

### R6: Office order refund/change approval
- **Rule:** Any refund or change on an office order (customer IDs starting with 'office-') requires approval from the account manager in #office-orders first.
- **Deterministic Logic:** customer_id starts with 'office-'
- **Thresholds/Values:** approval: #office-orders
- **Source Citation:** tomas (account-manager) Q: Office account refund process

### R7: General refund approval threshold
- **Rule:** Refunds of €300.00 or more require approval in #accounts before processing.
- **Deterministic Logic:** refund_amount_cents >= 30000
- **Thresholds/Values:** approval: #accounts
- **Source Citation:** aoife (accounts) Q: Invoice approval process

### R8: Packing cutoff for Tuesday boxes
- **Rule:** Tuesday boxes have a packing cutoff on Sunday at 18:00 Irish time. Changes after this cutoff apply to the following week.
- **Deterministic Logic:** delivery_day == 'Tuesday' and virtual_now > 2026-03-08T18:00:00Z
- **Source Citation:** declan (kitchen-operations) Q: Kitchen packing report details

### R9: Packing cutoff for Thursday boxes
- **Rule:** Thursday boxes have a packing cutoff on Tuesday at 18:00 Irish time. Changes after this cutoff apply to the following week.
- **Deterministic Logic:** delivery_day == 'Thursday' and virtual_now > 2026-03-10T18:00:00Z
- **Source Citation:** declan (kitchen-operations) Q: Kitchen packing report details

### R10: Packing cutoff for Saturday boxes
- **Rule:** Saturday boxes have a packing cutoff on Thursday at 18:00 Irish time. Changes after this cutoff apply to the following week.
- **Deterministic Logic:** delivery_day == 'Saturday' and virtual_now > 2026-03-12T18:00:00Z
- **Source Citation:** declan (kitchen-operations) Q: Kitchen packing report details

### R11: Change after cutoff
- **Rule:** Any change requested after the packing cutoff for a delivery day applies to the following week's delivery.
- **Deterministic Logic:** change_requested_after_cutoff == true
- **Source Citation:** declan (kitchen-operations) Q: Kitchen packing report details

### R12: Refund for spoiled items without photo
- **Rule:** If spoiled items are reported without a photo, request a photo and do not issue any money.
- **Deterministic Logic:** item_status == 'spoiled' and photo_provided == false
- **Source Citation:** aoife (accounts) Q: Refund process details

## Delivery Kinds

- **`ticket.created`** (fields: ticket_id, order_id) — fetch ticket -> lookup order -> apply policy *(tools)*
- **`approval.decided`** (fields: approval_id, decision) — fetch approval -> apply decision *(tools)*

## Webhooks & Async Events

- **`approval.decided`**: Execute or reject pending action once | Guard: Deduplicate on webhook-id and approval_id *(tools)*

## Explicit `[DEFAULT]` Decisions

- [DEFAULT] The default money unit is cents.
- [DEFAULT] The default signature for replies is 'The Larkspur Pantry team'.
- [DEFAULT] The default approval channel for office orders is '#office-orders'.
- [DEFAULT] The default for missing items is a refund to the card.
- [DEFAULT] The default for spoiled items is store credit, contingent on a photo.
- [DEFAULT] The default refund approval threshold is €300.00 (30000 cents).
- [DEFAULT] Packing cutoffs are defined per delivery day (Tuesday, Thursday, Saturday) in Irish time.
- [DEFAULT] Changes after a packing cutoff apply to the following week's delivery.
