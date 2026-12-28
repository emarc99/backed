#![no_std]
//! Backed: pay an exact USDC invoice with XLM, filled on the AXIS order book.
//!
//! The payer signs one transfer of at most `max_xlm` into this contract. The contract buys exactly
//! the invoiced USDC on AXIS with `FillOrKill`, sends it to the merchant, and refunds the unused
//! XLM, all in the same transaction. AXIS skips listed orders whose maker cannot settle. The
//! payer's own token allowances are never read or written.

mod errors;
mod types;

use soroban_sdk::{contract, contractimpl, panic_with_error, token, Address, Env, String, Vec};

pub use errors::PayError;
pub use types::{DataKey, InvoicePaid, Receipt};

/// The AXIS client, generated from the WASM deployed on testnet and mainnet (see `vendor/`).
#[allow(clippy::too_many_arguments)] // AXIS's own signatures
mod axis {
    soroban_sdk::contractimport!(file = "vendor/axis_orderbook.wasm");
}

/// Longest invoice id accepted, in bytes.
pub const MAX_INVOICE_ID: u32 = 64;

/// AXIS prices carry 18 decimals.
const PRICE_SCALE: i128 = 1_000_000_000_000_000_000;

const DAY: u32 = 17_280;
const INSTANCE_TTL_THRESHOLD: u32 = 30 * DAY;
const INSTANCE_TTL: u32 = 90 * DAY;

#[contract]
pub struct Backed;

#[contractimpl]
impl Backed {
    pub fn __constructor(env: Env, axis: Address, xlm: Address, usdc: Address) {
        let storage = env.storage().instance();
        storage.set(&DataKey::Axis, &axis);
        storage.set(&DataKey::Xlm, &xlm);
        storage.set(&DataKey::Usdc, &usdc);
    }

    /// Pay exactly `usdc_amount` USDC to `merchant` for `invoice_id`, spending at most `max_xlm`.
    ///
    /// `order_ids` are AXIS orders selling USDC for XLM, usually from an AXIS quote. Fails without
    /// moving anything if this invoice was already paid, the merchant cannot receive USDC, or AXIS
    /// cannot fill the exact amount within `max_xlm`.
    pub fn pay_invoice(
        env: Env,
        payer: Address,
        merchant: Address,
        invoice_id: String,
        usdc_amount: i128,
        max_xlm: i128,
        order_ids: Vec<u128>,
    ) -> Receipt {
        payer.require_auth();
        if usdc_amount <= 0 || max_xlm <= 0 {
            panic_with_error!(&env, PayError::InvalidAmount);
        }
        if invoice_id.is_empty() || invoice_id.len() > MAX_INVOICE_ID {
            panic_with_error!(&env, PayError::InvalidInvoiceId);
        }
        let this = env.current_contract_address();
        if merchant == this {
            panic_with_error!(&env, PayError::InvalidMerchant);
        }
        let key = DataKey::Paid(merchant.clone(), invoice_id.clone());
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, PayError::InvoiceAlreadyPaid);
        }

        let axis = Self::axis(env.clone());
        let xlm = Self::xlm(env.clone());
        let usdc = Self::usdc(env.clone());

        // A missing or deauthorized trustline would only fail after the trade. Check it first.
        if !matches!(
            token::StellarAssetClient::new(&env, &usdc).try_authorized(&merchant),
            Ok(Ok(true))
        ) {
            panic_with_error!(&env, PayError::MerchantCannotReceive);
        }

        // Highest XLM-per-USDC price any single order may have.
        let price_limit = max_xlm
            .checked_mul(PRICE_SCALE)
            .and_then(|scaled| scaled.checked_add(usdc_amount - 1))
            .map(|scaled| scaled / usdc_amount)
            .unwrap_or_else(|| panic_with_error!(&env, PayError::InvalidAmount));

        let xlm_token = token::Client::new(&env, &xlm);
        xlm_token.transfer(&payer, &this, &max_xlm);
        // AXIS may take up to max_xlm of this contract's XLM, until the end of this ledger.
        xlm_token.approve(&this, &axis, &max_xlm, &env.ledger().sequence());

        let (xlm_spent, usdc_bought, _) = axis::Client::new(&env, &axis).trade(
            &axis::TradeDirection::Buy,
            &axis::OrderKind::FillOrKill,
            &this,
            &usdc_amount,
            &xlm,
            &usdc,
            &price_limit,
            &order_ids,
            &0,
            &0,
            &None,
        );
        if usdc_bought != usdc_amount || xlm_spent > max_xlm {
            panic_with_error!(&env, PayError::Underfilled);
        }

        token::Client::new(&env, &usdc).transfer(&this, &merchant, &usdc_amount);
        let refund = max_xlm - xlm_spent;
        if refund > 0 {
            xlm_token.transfer(&this, &payer, &refund);
        }

        let receipt = Receipt {
            payer: payer.clone(),
            usdc_amount,
            xlm_spent,
            ledger: env.ledger().sequence(),
            paid_at: env.ledger().timestamp(),
        };
        env.storage().persistent().set(&key, &receipt);
        // Persistent entries are archived, never dropped, so a paid invoice stays paid even if its
        // TTL runs out. Extending it keeps the receipt cheap to read.
        let max_ttl = env.storage().max_ttl();
        env.storage()
            .persistent()
            .extend_ttl(&key, max_ttl - DAY, max_ttl);
        env.storage()
            .instance()
            .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL);

        InvoicePaid {
            merchant,
            invoice_id,
            payer,
            usdc_amount,
            xlm_spent,
        }
        .publish(&env);
        receipt
    }

    /// The receipt for `merchant`'s `invoice_id`, or `None` if it has not been paid.
    pub fn invoice(env: Env, merchant: Address, invoice_id: String) -> Option<Receipt> {
        env.storage()
            .persistent()
            .get(&DataKey::Paid(merchant, invoice_id))
    }

    pub fn axis(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Axis).unwrap()
    }

    pub fn xlm(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Xlm).unwrap()
    }

    pub fn usdc(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Usdc).unwrap()
    }
}

#[cfg(test)]
mod test;
