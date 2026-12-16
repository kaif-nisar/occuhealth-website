import 'package:flutter_test/flutter_test.dart';
import 'package:occuhealth_mobile/providers/new_booking_provider.dart';

void main() {
  test('defaults to Mr. / Male', () {
    final prov = NewBookingProvider();
    expect(prov.patientTitle, 'Mr.');
    expect(prov.gender, 'Male');
  });

  test('choosing a title sets the gender it implies', () {
    final prov = NewBookingProvider();
    prov.setPatientTitle('Mrs.');
    expect(prov.gender, 'Female');
    prov.setPatientTitle('Master');
    expect(prov.gender, 'Male');
    prov.setPatientTitle('Miss');
    expect(prov.gender, 'Female');
    prov.setPatientTitle('Baby');
    expect(prov.gender, 'Female');
    prov.setPatientTitle('Mr.');
    expect(prov.gender, 'Male');

    // Dr. carries no gender: keep what was chosen.
    prov.setGender('Female');
    prov.setPatientTitle('Dr.');
    expect(prov.gender, 'Female');
  });

  test('changing the gender keeps the title consistent', () {
    final prov = NewBookingProvider();
    prov.setGender('Female');
    expect(prov.patientTitle, 'Ms.');
    prov.setGender('Male');
    expect(prov.patientTitle, 'Mr.');

    prov.setPatientTitle('Master');
    prov.setGender('Female');
    expect(prov.patientTitle, 'Baby');
    prov.setGender('Male');
    expect(prov.patientTitle, 'Master');

    prov.setGender('Other');
    expect(prov.patientTitle, 'Master');
  });

  test('booked name is title + name, without doubling a typed title', () {
    final prov = NewBookingProvider();
    prov.setPatientName('  Ravi Kumar ');
    expect(prov.patientFullName, 'Mr. Ravi Kumar');

    prov.setPatientName('mr. Ravi Kumar');
    expect(prov.patientFullName, 'Mr. Ravi Kumar');

    prov.setPatientTitle('Mrs.');
    prov.setPatientName('Mrs Sunita');
    expect(prov.patientFullName, 'Mrs. Sunita');

    // "Baby" can be part of a real name: kept unless it repeats the title.
    prov.setPatientName('Baby Devi');
    expect(prov.patientFullName, 'Mrs. Baby Devi');
    prov.setPatientTitle('Baby');
    expect(prov.patientFullName, 'Baby Devi');

    prov.setPatientName('   ');
    expect(prov.patientFullName, '');
  });

  test('reset restores Mr. / Male', () {
    final prov = NewBookingProvider();
    prov.setPatientTitle('Mrs.');
    prov.resetForm();
    expect(prov.patientTitle, 'Mr.');
    expect(prov.gender, 'Male');
  });
}
