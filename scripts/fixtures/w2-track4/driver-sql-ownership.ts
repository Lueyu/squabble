/** Attach context at query enqueue, not at a socket callback (pooling can change async context). */
export class DriverSqlOwnership<Owner> {
  private readonly commands: Array<{ query: string; owner: Owner | undefined; transaction?: symbol; begin?: boolean }> = [];
  private readonly transactions = new Map<number, { token: symbol; owner: Owner | undefined }>();
  get pendingCount(): number { return this.commands.length; }
  constructor(private readonly currentOwner: () => Owner | undefined) {}
  private normalize(query: string): string { return query.trim().replace(/\s+/gu, ' '); }

  observe(connection: number, query: string): Owner | undefined {
    const text = this.normalize(query);
    if (text.startsWith('begin')) {
      const index = this.commands.findIndex(command => command.begin && command.query === text);
      if (index < 0) throw new Error('UNATTRIBUTED_BEGIN');
      const command = this.commands.splice(index, 1)[0];
      if (!command.transaction) throw new Error('TRANSACTION_TOKEN_MISSING');
      this.transactions.set(connection, { token: command.transaction, owner: command.owner });
      return command.owner;
    }
    const transaction = this.transactions.get(connection);
    const index = this.commands.findIndex(command => command.query === text
      && command.transaction === transaction?.token && !command.begin);
    const command = index >= 0 ? this.commands.splice(index, 1)[0] : undefined;
    if (text === 'commit' || text === 'rollback') this.transactions.delete(connection);
    return transaction ? transaction.owner : command?.owner;
  }

  wrap<T extends object>(client: T, transaction?: { token: symbol; owner: Owner | undefined }): T {
    return new Proxy(client, { get: (target, property) => {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'unsafe') return (...args: unknown[]) => {
        if (typeof args[0] !== 'string') throw new Error('SQL_TEXT_REQUIRED');
        this.commands.push({ query: this.normalize(args[0]), transaction: transaction?.token,
          owner: transaction ? transaction.owner : this.currentOwner() });
        return Reflect.apply(value, target, args);
      };
      if (property === 'begin') return (...args: unknown[]) => {
        const callback = typeof args[0] === 'function' ? args[0] : args[1];
        if (typeof callback !== 'function') throw new Error('TRANSACTION_CALLBACK_REQUIRED');
        const options = typeof args[0] === 'string' ? args[0] : '';
        const token = Symbol('transaction'), owner = this.currentOwner();
        this.commands.push({ query: this.normalize(`begin ${options}`), transaction: token, owner, begin: true });
        const run = async (reserved: object) => {
          try {
            const result: unknown = await Reflect.apply(callback, undefined, [this.wrap(reserved, { token, owner })]);
            this.commands.push({ query: 'commit', transaction: token, owner });
            return result;
          } catch (error) {
            this.commands.push({ query: 'rollback', transaction: token, owner });
            throw error;
          }
        };
        return Reflect.apply(value, target, typeof args[0] === 'string' ? [options, run] : [run]);
      };
      return value;
    } });
  }
}
