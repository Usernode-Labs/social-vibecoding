export default async function refuse({ code }, { fail }) {
  fail(409, code, `Refused: ${code}`);
}
