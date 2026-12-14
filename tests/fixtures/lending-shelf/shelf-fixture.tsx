import { createFileRoute } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { table } from '../tables';

export const Route = createFileRoute('/')({ component: Shelf });

const fault: string = 'none';
const entries = table('entries');
type Book = { id: number; title: string; borrower: string; returned: boolean };

function Shelf() {
  const [books, setBooks] = useState<Book[]>([]);
  useEffect(() => {
    void entries.list().then(({ rows }) => {
      setBooks(rows.map(row => ({ ...JSON.parse(row.text), id: row.id })));
    });
  }, []);
  async function add(data: FormData) {
    const loan = { title: String(data.get('title')), borrower: String(data.get('borrower')), returned: false };
    const row = fault === 'lost' ? { id: 1 } : await entries.create({ text: JSON.stringify(loan) });
    setBooks([{ ...loan, id: row.id }]);
  }
  async function mark(book: Book) {
    const next = { ...book, returned: true };
    await entries.update(book.id, { text: JSON.stringify(next) });
    setBooks([next]);
  }
  return <main>
    <form action={add}>
      <label>Book title<input name="title" /></label>
      <label>Borrower<input name="borrower" /></label>
      <button>Add book</button>
    </form>
    <section aria-label="Outstanding"><ul>
      {books.filter(b => !b.returned || fault === 'duplicate').map(book =>
        <li key={book.id}><span>{book.title}</span><button onClick={() => void mark(book)}>Mark returned</button></li>)}
    </ul></section>
    <section aria-label="Returned"><ul>
      {books.filter(b => b.returned).map(book => <li key={book.id}>{book.title}</li>)}
    </ul></section>
  </main>;
}
