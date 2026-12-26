pub const PRECISION: i128 = 1_000_000_000_000_000_000;
pub const MAX_ORDERS: u32 = 20;
pub const MAX_HOPS: u32 = 3;

pub fn limit_price_sell(sell_amount: i128, min_out: i128) -> i128 {
    let scaled = min_out.checked_mul(PRECISION).unwrap();
    let price = (scaled + sell_amount - 1) / sell_amount;
    if price < 100 {
        100
    } else {
        price
    }
}

pub fn limit_price_buy(max_in: i128, exact_out: i128) -> i128 {
    let scaled = max_in.checked_mul(PRECISION).unwrap();
    (scaled + exact_out - 1) / exact_out
}

pub fn sell_threshold(limit: i128) -> i128 {
    PRECISION
        .checked_mul(PRECISION)
        .unwrap()
        .checked_div(limit)
        .unwrap()
}

pub fn fill_sell(left: i128, amount: i128, price: i128) -> (i128, i128) {
    let cost = mul_div_ceil(amount, price, PRECISION);
    if left >= cost {
        (cost, amount)
    } else {
        let bought = mul_div_floor(left, PRECISION, price);
        let sold = mul_div_ceil(bought, price, PRECISION);
        (sold, bought)
    }
}

pub fn fill_buy(need: i128, amount: i128, price: i128, left_in: i128) -> (i128, i128) {
    let take = if amount < need { amount } else { need };
    let cost = mul_div_ceil(take, price, PRECISION);
    if cost <= left_in {
        (cost, take)
    } else {
        let bought = mul_div_floor(left_in, PRECISION, price);
        let sold = mul_div_ceil(bought, price, PRECISION);
        (sold, bought)
    }
}

pub fn is_dust(amount: i128, price: i128) -> bool {
    price > 0 && mul_div_floor(amount, PRECISION, price) == 0
}

pub fn mul_div_floor(a: i128, b: i128, denom: i128) -> i128 {
    a.checked_mul(b).unwrap() / denom
}

pub fn mul_div_ceil(a: i128, b: i128, denom: i128) -> i128 {
    let prod = a.checked_mul(b).unwrap();
    (prod + denom - 1) / denom
}
