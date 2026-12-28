#![no_std]
//! A minimal Soroban smart account for `npm run demo`: one ed25519 owner key, no recovery and no
//! spending policy. Passkey wallets authorize through the same `__check_auth` interface.
//! Not for real funds.

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl, contracttype,
    crypto::Hash,
    BytesN, Env, Vec,
};

#[contracttype]
pub enum DataKey {
    Owner,
}

/// Same shape as a classic account signature, so SDK signing helpers work unchanged.
#[contracttype]
#[derive(Clone)]
pub struct Signature {
    pub public_key: BytesN<32>,
    pub signature: BytesN<64>,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum WalletError {
    UnknownSigner = 1,
}

#[contract]
pub struct DemoWallet;

#[contractimpl]
impl DemoWallet {
    pub fn __constructor(env: Env, owner: BytesN<32>) {
        env.storage().instance().set(&DataKey::Owner, &owner);
    }
}

#[contractimpl]
impl CustomAccountInterface for DemoWallet {
    type Signature = Vec<Signature>;
    type Error = WalletError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signatures: Vec<Signature>,
        _auth_contexts: Vec<Context>,
    ) -> Result<(), WalletError> {
        let owner: BytesN<32> = env.storage().instance().get(&DataKey::Owner).unwrap();
        match signatures.get(0) {
            Some(signed) if signatures.len() == 1 && signed.public_key == owner => {
                env.crypto()
                    .ed25519_verify(&owner, &signature_payload.into(), &signed.signature);
                Ok(())
            }
            _ => Err(WalletError::UnknownSigner),
        }
    }
}

#[cfg(test)]
mod test {
    extern crate std;

    use super::{DemoWallet, Signature};
    use ed25519_dalek::{Signer, SigningKey};
    use soroban_sdk::{vec, BytesN, Env, IntoVal, Vec};

    fn check(env: &Env, owner: &SigningKey, signer: &SigningKey) -> bool {
        let wallet = env.register(
            DemoWallet,
            (BytesN::from_array(env, &owner.verifying_key().to_bytes()),),
        );
        let payload = BytesN::from_array(env, &[7; 32]);
        let signed = Signature {
            public_key: BytesN::from_array(env, &signer.verifying_key().to_bytes()),
            signature: BytesN::from_array(env, &signer.sign(&payload.to_array()).to_bytes()),
        };
        let signatures: Vec<Signature> = vec![env, signed];
        env.try_invoke_contract_check_auth::<soroban_sdk::Error>(
            &wallet,
            &payload,
            signatures.into_val(env),
            &Vec::new(env),
        )
        .is_ok()
    }

    #[test]
    fn accepts_the_owner_and_rejects_another_key() {
        let env = Env::default();
        let owner = SigningKey::from_bytes(&[1; 32]);
        let stranger = SigningKey::from_bytes(&[2; 32]);
        assert!(check(&env, &owner, &owner));
        assert!(!check(&env, &owner, &stranger));
    }
}
