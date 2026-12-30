//! El límite de peticiones: una cubeta de fichas en la memoria del proceso.

use std::{
    sync::{Mutex, PoisonError},
    time::Instant,
};

pub struct Bucket {
    per_minute: f64,
    /// Fichas que quedan y cuándo se contaron.
    state: Mutex<(f64, Instant)>,
}

impl Bucket {
    pub fn new(per_minute: u32) -> Self {
        Self { per_minute: f64::from(per_minute), state: Mutex::new((f64::from(per_minute), Instant::now())) }
    }

    /// Toma una ficha, si queda.
    pub fn take(&self) -> bool {
        self.take_at(Instant::now())
    }

    fn take_at(&self, now: Instant) -> bool {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let earned = now.saturating_duration_since(state.1).as_secs_f64() * self.per_minute / 60.0;
        state.0 = (state.0 + earned).min(self.per_minute);
        state.1 = state.1.max(now);
        if state.0 < 1.0 {
            return false;
        }
        state.0 -= 1.0;
        true
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn it_empties_and_refills_with_time_and_never_beyond_its_size() {
        let bucket = Bucket::new(60);
        let start = Instant::now();
        assert!((0..60).all(|_| bucket.take_at(start)));
        assert!(!bucket.take_at(start));
        assert!(!bucket.take_at(start + Duration::from_millis(900)));
        assert!(bucket.take_at(start + Duration::from_millis(1100)));
        let later = start + Duration::from_secs(3600);
        assert_eq!((0..100).filter(|_| bucket.take_at(later)).count(), 60);
    }
}
