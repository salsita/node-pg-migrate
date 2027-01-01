export const up = (pgm) => {
  pgm.noTransaction();
  pgm.createTable(
    'reservations',
    {
      venue: 'integer',
      seat: 'integer',
      ticket: {
        type: 'integer',
        constraints: [
          { type: 'UNIQUE', name: 'reservations_ticket_key' },
          { type: 'CHECK', name: 'positive_ticket', expression: 'ticket > 0' },
        ],
      },
    },
    {
      constraints: [
        {
          type: 'PRIMARY KEY',
          name: 'reservations_pkey',
          columns: ['venue', 'seat'],
        },
      ],
    }
  );
  pgm.createTable(
    'reservation_notes',
    { venue: 'integer', seat: 'integer', note: 'text' },
    {
      constraints: [
        {
          type: 'FOREIGN KEY',
          name: 'reserved_seat',
          columns: ['venue', 'seat'],
          references: { name: 'reservations', columns: ['venue', 'seat'] },
        },
      ],
    }
  );
};
