//! Tests run against the AXIS WASM deployed on Stellar (`vendor/`), not a mock of it.
//! Maker orders are written straight into AXIS storage in the layout AXIS uses, which skips the
//! oracle listing a new order needs. The mock oracle only answers the two calls AXIS's
//! constructor makes.

extern crate std;

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Events as _, Ledger as _},
    token, vec, Address, Env, Event as _, IntoVal, String, Symbol, Val, Vec,
};

use crate::{axis, Backed, BackedClient, InvoicePaid, PayError, MAX_INVOICE_ID};

const ONE: i128 = 10_000_000; // one XLM or one USDC, in stroops
const PRICE_4: i128 = 4_000_000_000_000_000_000; // 4 XLM per USDC

#[contracttype]
pub enum FeeConfig {
    Some((Address, i128)),
    None,
}

#[contract]
struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn decimals(_env: Env) -> u32 {
        14
    }
    pub fn fee_config(env: Env) -> FeeConfig {
        FeeConfig::Some((env.current_contract_address(), 1))
    }
}

struct Setup {
    env: Env,
    backed: BackedClient<'static>,
    axis: Address,
    xlm: Address,
    usdc: Address,
    payer: Address,
    merchant: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|ledger| {
        ledger.sequence_number = 100;
        ledger.timestamp = 1_800_000_000;
    });
    let issuer = Address::generate(&env);
    let xlm = env
        .register_stellar_asset_contract_v2(issuer.clone())
        .address();
    let usdc = env.register_stellar_asset_contract_v2(issuer).address();
    let oracle = env.register(MockOracle, ());
    let axis = env.register(axis::WASM, (Address::generate(&env), oracle, 0i128));
    let backed_id = env.register(Backed, (axis.clone(), xlm.clone(), usdc.clone()));
    let payer = Address::generate(&env);
    token::StellarAssetClient::new(&env, &xlm).mint(&payer, &(10 * ONE));
    Setup {
        backed: BackedClient::new(&env, &backed_id),
        axis,
        xlm,
        usdc,
        payer,
        merchant: Address::generate(&env),
        env,
    }
}

impl Setup {
    /// A maker order selling `usdc` for XLM at `price`. `allowance` is what AXIS may take from it.
    fn order(&self, id: u128, usdc: i128, price: i128, allowance: i128) -> Address {
        let env = &self.env;
        let maker = Address::generate(env);
        token::StellarAssetClient::new(env, &self.usdc).mint(&maker, &usdc);
        if allowance > 0 {
            token::Client::new(env, &self.usdc).approve(&maker, &self.axis, &allowance, &3_000);
        }
        let entry: Vec<Val> = vec![
            env,
            maker.to_val(),
            self.usdc.to_val(),
            self.xlm.to_val(),
            usdc.into_val(env),
            price.into_val(env),
        ];
        env.as_contract(&self.axis, || env.storage().persistent().set(&id, &entry));
        maker
    }

    fn id(&self, text: &str) -> String {
        String::from_str(&self.env, text)
    }

    fn balance(&self, token: &Address, holder: &Address) -> i128 {
        token::Client::new(&self.env, token).balance(holder)
    }

    fn issue(&self, id: &str, usdc: i128) {
        self.backed
            .issue_invoice(&self.merchant, &self.id(id), &usdc);
    }

    fn try_issue(&self, id: &str, usdc: i128) -> soroban_sdk::Error {
        self.backed
            .try_issue_invoice(&self.merchant, &self.id(id), &usdc)
            .unwrap_err()
            .unwrap()
    }

    fn pay(&self, id: &str, usdc: i128, max_xlm: i128, orders: &[u128]) -> crate::Receipt {
        let mut list = Vec::new(&self.env);
        for order in orders {
            list.push_back(*order);
        }
        self.backed.pay_invoice(
            &self.payer,
            &self.merchant,
            &self.id(id),
            &usdc,
            &max_xlm,
            &list,
        )
    }

    fn try_pay(&self, id: &str, usdc: i128, max_xlm: i128, orders: &[u128]) -> soroban_sdk::Error {
        let mut list = Vec::new(&self.env);
        for order in orders {
            list.push_back(*order);
        }
        self.backed
            .try_pay_invoice(
                &self.payer,
                &self.merchant,
                &self.id(id),
                &usdc,
                &max_xlm,
                &list,
            )
            .unwrap_err()
            .unwrap()
    }
}

fn contract_error(code: u32) -> soroban_sdk::Error {
    soroban_sdk::Error::from_contract_error(code)
}

#[test]
fn requires_the_merchants_signature_on_the_exact_terms() {
    let s = setup();
    let env = &s.env;
    let id = s.id("INV-1");
    env.set_auths(&[]);
    assert!(s.backed.try_issue_invoice(&s.merchant, &id, &ONE).is_err());
    assert_eq!(s.backed.invoice_amount(&s.merchant, &id), None);

    env.mock_all_auths();
    s.issue("INV-1", ONE);
    assert_eq!(
        env.auths(),
        std::vec![(
            s.merchant.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    s.backed.address.clone(),
                    Symbol::new(env, "issue_invoice"),
                    (s.merchant.clone(), id.clone(), ONE).into_val(env),
                )),
                sub_invocations: std::vec![],
            },
        )]
    );
    assert_eq!(s.backed.invoice_amount(&s.merchant, &id), Some(ONE));
    assert_eq!(s.backed.invoice(&s.merchant, &id), None);
}

#[test]
fn refuses_to_replace_an_issued_invoice() {
    let s = setup();
    s.issue("INV-1", ONE);
    assert_eq!(s.try_issue("INV-1", ONE), contract_error(109));
    assert_eq!(s.try_issue("INV-1", 2 * ONE), contract_error(109));
    assert_eq!(
        s.backed.invoice_amount(&s.merchant, &s.id("INV-1")),
        Some(ONE)
    );
}

#[test]
fn rejects_unissued_short_and_excess_payments_before_trading() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    let amount = ONE / 4;
    assert_eq!(
        s.try_pay("INV-1", amount, 2 * ONE, &[1]),
        contract_error(107)
    );
    assert_eq!(s.backed.invoice_amount(&s.merchant, &s.id("INV-1")), None);

    s.issue("INV-1", amount);
    for wrong in [amount - 1, amount + 1] {
        assert_eq!(
            s.try_pay("INV-1", wrong, 2 * ONE, &[1]),
            contract_error(108)
        );
    }
    assert_eq!(s.balance(&s.xlm, &s.payer), 10 * ONE);
    assert_eq!(s.balance(&s.usdc, &s.merchant), 0);
    assert_eq!(s.backed.invoice(&s.merchant, &s.id("INV-1")), None);
    assert_eq!(
        s.backed.invoice_amount(&s.merchant, &s.id("INV-1")),
        Some(amount)
    );
    s.pay("INV-1", amount, 2 * ONE, &[1]);
}

#[test]
fn pays_the_exact_amount_and_refunds_the_rest() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    s.issue("INV-1", ONE / 4);

    let receipt = s.pay("INV-1", ONE / 4, 2 * ONE, &[1]);
    let paid = InvoicePaid {
        merchant: s.merchant.clone(),
        invoice_id: s.id("INV-1"),
        payer: s.payer.clone(),
        usdc_amount: ONE / 4,
        xlm_spent: ONE,
    };
    assert!(s
        .env
        .events()
        .all()
        .filter_by_contract(&s.backed.address)
        .events()
        .contains(&paid.to_xdr(&s.env, &s.backed.address)));

    assert_eq!(receipt.max_xlm, 2 * ONE);
    assert_eq!(receipt.xlm_spent, ONE);
    assert_eq!(receipt.max_xlm - receipt.xlm_spent, ONE);
    assert_eq!(receipt.usdc_amount, ONE / 4);
    assert_eq!(receipt.paid_at, 1_800_000_000);
    assert_eq!(s.balance(&s.usdc, &s.merchant), ONE / 4);
    assert_eq!(s.balance(&s.xlm, &s.payer), 9 * ONE);
    assert_eq!(s.balance(&s.xlm, &s.backed.address), 0);
    assert_eq!(s.balance(&s.usdc, &s.backed.address), 0);
    assert_eq!(s.backed.invoice(&s.merchant, &s.id("INV-1")), Some(receipt));
}

#[test]
fn axis_skips_a_maker_that_cannot_pay_and_fills_from_the_next() {
    let s = setup();
    s.order(1, ONE, PRICE_4 - 1, 0); // cheaper, but no allowance
    s.order(2, ONE, PRICE_4, ONE);
    s.issue("INV-1", ONE / 4);

    let receipt = s.pay("INV-1", ONE / 4, 2 * ONE, &[1, 2]);
    let skipped = axis::OrderSkippedEvent { order: 1 };
    assert!(s
        .env
        .events()
        .all()
        .filter_by_contract(&s.axis)
        .events()
        .contains(&skipped.to_xdr(&s.env, &s.axis)));

    assert_eq!(receipt.xlm_spent, ONE);
    assert_eq!(s.balance(&s.usdc, &s.merchant), ONE / 4);
    let axis = axis::Client::new(&s.env, &s.axis);
    assert_eq!(axis.order(&1).unwrap().amount, ONE);
    assert_eq!(axis.order(&2).unwrap().amount, ONE - ONE / 4);
}

#[test]
fn refuses_to_pay_the_same_invoice_twice() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    s.issue("INV-1", ONE / 4);
    let receipt = s.pay("INV-1", ONE / 4, 2 * ONE, &[1]);

    let error = s.try_pay("INV-1", ONE / 4, 2 * ONE, &[1]);

    assert_eq!(error, contract_error(104));
    assert_eq!(s.try_issue("INV-1", ONE), contract_error(109));
    assert_eq!(
        s.backed.invoice_amount(&s.merchant, &s.id("INV-1")),
        Some(ONE / 4)
    );
    assert_eq!(s.backed.invoice(&s.merchant, &s.id("INV-1")), Some(receipt));
    assert_eq!(s.balance(&s.usdc, &s.merchant), ONE / 4);
    assert_eq!(s.balance(&s.xlm, &s.payer), 9 * ONE);
}

#[test]
fn invoice_ids_belong_to_one_merchant() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    s.issue("INV-1", ONE / 4);
    s.pay("INV-1", ONE / 4, 2 * ONE, &[1]);

    let other = Address::generate(&s.env);
    assert_eq!(s.backed.invoice_amount(&other, &s.id("INV-1")), None);
    s.backed.issue_invoice(&other, &s.id("INV-1"), &(ONE / 2));
    s.backed.pay_invoice(
        &s.payer,
        &other,
        &s.id("INV-1"),
        &(ONE / 2),
        &(2 * ONE),
        &vec![&s.env, 1u128],
    );
    assert_eq!(s.balance(&s.usdc, &other), ONE / 2);
    assert_eq!(s.balance(&s.usdc, &s.merchant), ONE / 4);
}

#[test]
fn leaves_the_payers_allowance_and_its_expiry_untouched() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    s.issue("INV-1", ONE / 4);
    let xlm = token::Client::new(&s.env, &s.xlm);
    // A standing allowance the payer granted AXIS for their own orders, expiring at ledger 3000.
    xlm.approve(&s.payer, &s.axis, &(5 * ONE), &3_000);

    s.pay("INV-1", ONE / 4, 2 * ONE, &[1]);

    assert_eq!(xlm.allowance(&s.payer, &s.axis), 5 * ONE);
    s.env.ledger().with_mut(|l| l.sequence_number = 3_000);
    assert_eq!(xlm.allowance(&s.payer, &s.axis), 5 * ONE);
    s.env.ledger().with_mut(|l| l.sequence_number = 3_001);
    assert_eq!(xlm.allowance(&s.payer, &s.axis), 0);
}

#[test]
fn moves_nothing_when_axis_cannot_fill_the_exact_amount() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    s.issue("INV-1", 2 * ONE);

    let error = s.try_pay("INV-1", 2 * ONE, 9 * ONE, &[1]);

    assert_eq!(error, contract_error(709)); // AXIS NotFilled
    assert_eq!(s.balance(&s.xlm, &s.payer), 10 * ONE);
    assert_eq!(s.balance(&s.usdc, &s.merchant), 0);
    assert_eq!(s.backed.invoice(&s.merchant, &s.id("INV-1")), None);
    assert_eq!(
        s.backed.invoice_amount(&s.merchant, &s.id("INV-1")),
        Some(2 * ONE)
    );
    assert_eq!(
        axis::Client::new(&s.env, &s.axis).order(&1).unwrap().amount,
        ONE
    );

    // The original order and invoice can still be used when more liquidity arrives.
    s.order(2, ONE, PRICE_4, ONE);
    s.pay("INV-1", 2 * ONE, 9 * ONE, &[1, 2]);
    assert_eq!(s.balance(&s.usdc, &s.merchant), 2 * ONE);
}

#[test]
fn never_pays_an_order_priced_above_the_maximum() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    s.issue("INV-1", ONE / 4);

    // 0.25 USDC at 4 XLM costs 1 XLM; the payer allows 0.9.
    let error = s.try_pay("INV-1", ONE / 4, 9 * ONE / 10, &[1]);

    assert_eq!(error, contract_error(709));
    assert_eq!(s.balance(&s.xlm, &s.payer), 10 * ONE);
}

#[test]
fn refuses_a_merchant_that_cannot_receive_usdc() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    // A classic account with no USDC trustline.
    let merchant =
        Address::from_string(&s.id("GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"));
    s.backed
        .issue_invoice(&merchant, &s.id("INV-1"), &(ONE / 4));

    let error = s
        .backed
        .try_pay_invoice(
            &s.payer,
            &merchant,
            &s.id("INV-1"),
            &(ONE / 4),
            &(2 * ONE),
            &vec![&s.env, 1u128],
        )
        .unwrap_err()
        .unwrap();

    assert_eq!(error, PayError::MerchantCannotReceive.into());
    assert_eq!(s.balance(&s.xlm, &s.payer), 10 * ONE);
}

#[test]
fn rejects_bad_amounts_and_invoice_ids() {
    let s = setup();
    let long = "x".repeat(MAX_INVOICE_ID as usize + 1);
    assert_eq!(s.try_issue("INV-1", 0), PayError::InvalidAmount.into());
    assert_eq!(s.try_issue("INV-1", -1), PayError::InvalidAmount.into());
    assert_eq!(s.try_issue("", ONE), PayError::InvalidInvoiceId.into());
    assert_eq!(s.try_issue(&long, ONE), PayError::InvalidInvoiceId.into());
    assert_eq!(
        s.backed
            .try_issue_invoice(&s.backed.address, &s.id("INV-1"), &ONE)
            .unwrap_err()
            .unwrap(),
        PayError::InvalidMerchant.into()
    );
    assert_eq!(s.backed.invoice_amount(&s.merchant, &s.id("INV-1")), None);
    assert_eq!(
        s.try_pay("INV-1", 0, ONE, &[1]),
        PayError::InvalidAmount.into()
    );
    assert_eq!(
        s.try_pay("INV-1", ONE, 0, &[1]),
        PayError::InvalidAmount.into()
    );
    assert_eq!(
        s.try_pay("", ONE, ONE, &[1]),
        PayError::InvalidInvoiceId.into()
    );
    assert_eq!(
        s.try_pay(&long, ONE, ONE, &[1]),
        PayError::InvalidInvoiceId.into()
    );
}

#[test]
fn the_payer_signs_only_one_bounded_xlm_transfer() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    s.issue("INV-1", ONE / 4);
    s.pay("INV-1", ONE / 4, 2 * ONE, &[1]);

    let env = &s.env;
    let args = (
        s.payer.clone(),
        s.merchant.clone(),
        s.id("INV-1"),
        ONE / 4,
        2 * ONE,
        vec![env, 1u128],
    )
        .into_val(env);
    assert_eq!(
        env.auths(),
        std::vec![(
            s.payer.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    s.backed.address.clone(),
                    Symbol::new(env, "pay_invoice"),
                    args,
                )),
                sub_invocations: std::vec![AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        s.xlm.clone(),
                        symbol_short!("transfer"),
                        (s.payer.clone(), s.backed.address.clone(), 2 * ONE).into_val(env),
                    )),
                    sub_invocations: std::vec![],
                }],
            },
        )]
    );
}

#[test]
fn requires_the_payers_signature() {
    let s = setup();
    s.order(1, ONE, PRICE_4, ONE);
    s.issue("INV-1", ONE / 4);
    s.env.set_auths(&[]);

    let result = s.backed.try_pay_invoice(
        &s.payer,
        &s.merchant,
        &s.id("INV-1"),
        &(ONE / 4),
        &(2 * ONE),
        &vec![&s.env, 1u128],
    );

    assert!(result.is_err());
    assert_eq!(s.balance(&s.xlm, &s.payer), 10 * ONE);
}
