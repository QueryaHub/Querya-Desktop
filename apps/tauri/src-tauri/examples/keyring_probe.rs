fn main() {
    for id in [
        "fa82bdfe-ec0b-4428-98d0-783993985f5a",
        "b1000000-0000-4000-8000-000000000001",
        "b1000000-0000-4000-8000-000000000002",
    ] {
        let e = keyring::Entry::new(
            "com.queryahub.querya-tauri",
            &format!("querya.tauri.v1.conn.{id}.password"),
        )
        .unwrap();
        e.set_password("querya").unwrap();
        println!("{id}: {:?}", e.get_password());
    }
}
