import Link from "next/link";

export default function HomePage() {
  return (
    <main>
      <h1>Clean Server Page</h1>
      <img src="/hero.png" alt="Product workspace" width={800} height={500} />
      <Link href="/pricing">View pricing</Link>
    </main>
  );
}
