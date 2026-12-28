import { useEffect, useState } from "react";

export function UsersList() {
  const [users, setUsers] = useState([]);

  useEffect(() => {
    fetch("/api/users").then((r) => r.json()).then(setUsers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <ul>{users.map((u) => <li key={u.id}>{u.name}</li>)}</ul>;
}
